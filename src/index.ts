import { WalletDurableObject } from "./wallet";
import { WalletPoolDurableObject } from "./pool";
import type { StoredTx, SubmitTxRequest } from "./types";
import { privateKeyToAccount } from "viem/accounts";
import {
	type AbiFunction,
	type Hex,
	encodeFunctionData,
	parseAbiItem,
} from "viem";

export { WalletDurableObject, WalletPoolDurableObject };

const MIN_RETRY_GAS_LIMIT = 21_000n;
const MAX_RETRY_GAS_LIMIT = 16_777_216n;

let cachedAddresses: string[] | null = null;
function getAddresses(privateKeys: string): string[] {
	if (!cachedAddresses) {
		cachedAddresses = privateKeys
			.split(",")
			.map((k) => privateKeyToAccount(k.trim() as Hex).address.toLowerCase());
	}
	return cachedAddresses;
}

export interface Env {
	WALLET: DurableObjectNamespace<WalletDurableObject>;
	WALLET_POOL: DurableObjectNamespace<WalletPoolDurableObject>;
	RPC_URL: string;
	PRIVATE_KEYS: string;
	CHAIN_ID: string;
	API_KEY?: string;
}

function validateTxRequest(body: SubmitTxRequest): string | null {
	if (!body.to) return "Missing 'to' address";
	if (body.abi) {
		try {
			const abiItem = parseAbiItem(`function ${body.abi}`) as AbiFunction;
			encodeFunctionData({
				abi: [abiItem],
				functionName: abiItem.name,
				args: body.args ?? [],
			});
		} catch (err) {
			return `Invalid abi/args: ${
				err instanceof Error ? err.message : String(err)
			}`;
		}
	}
	return null;
}

function parseRetryGasLimit(value: unknown): bigint | null {
	if (typeof value !== "string" || !/^\d+$/.test(value)) {
		return null;
	}

	const gasLimit = BigInt(value);
	if (gasLimit < MIN_RETRY_GAS_LIMIT || gasLimit > MAX_RETRY_GAS_LIMIT) {
		return null;
	}
	return gasLimit;
}

function serializeTransaction(transaction: StoredTx & { status: string }): Omit<
	StoredTx,
	"params"
> & {
	status: string;
	params: {
		to: Hex;
		value?: string;
		data?: Hex;
		gas?: string;
	};
} {
	const { value, gas, ...params } = transaction.params;
	return {
		...transaction,
		params: {
			...params,
			...(value === undefined ? {} : { value: value.toString() }),
			...(gas === undefined ? {} : { gas: gas.toString() }),
		},
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		// Auth check (skipped if API_KEY is not set)
		if (env.API_KEY && path !== "/health") {
			const token = request.headers
				.get("Authorization")
				?.replace("Bearer ", "");
			if (token !== env.API_KEY) {
				return Response.json({ error: "Unauthorized" }, { status: 401 });
			}
		}

		// Route: POST /pool/send - auto-select wallet from pool
		if (request.method === "POST" && path === "/pool/send") {
			const body = (await request.json()) as SubmitTxRequest;
			const validationError = validateTxRequest(body);
			if (validationError) {
				return Response.json({ error: validationError }, { status: 400 });
			}

			// Get next wallet address from pool
			const pool = env.WALLET_POOL.getByName("default");
			const address = await pool.getNextWallet();

			// Forward to that wallet's DO
			const wallet = env.WALLET.getByName(address);
			const walletResponse = await wallet.handleSubmitTransaction(
				address,
				body,
			);
			return Response.json({ ...walletResponse, wallet: address });
		}

		// Route: GET /pool/wallets - list all wallets in pool
		if (request.method === "GET" && path === "/pool/wallets") {
			return Response.json({ wallets: getAddresses(env.PRIVATE_KEYS) });
		}

		// Route: GET /pool/disabled - get disabled wallets
		if (request.method === "GET" && path === "/pool/disabled") {
			const pool = env.WALLET_POOL.getByName("default");
			const disabled = await pool.getDisabledWallets();
			return Response.json({ disabled });
		}

		// Route: POST /pool/refresh - trigger immediate balance recheck
		if (request.method === "POST" && path === "/pool/refresh") {
			const pool = env.WALLET_POOL.getByName("default");
			const result = await pool.refresh();
			return Response.json(result);
		}

		// Route: /wallets/:address/* - direct wallet access
		const walletMatch = path.match(/^\/wallets\/([^/]+)(\/.*)?$/);
		if (walletMatch) {
			const address = walletMatch[1].toLowerCase();
			const subPath = walletMatch[2] || "/";

			if (!getAddresses(env.PRIVATE_KEYS).includes(address)) {
				return Response.json({ error: "Wallet not found" }, { status: 404 });
			}

			if (subPath === "/send" && request.method === "POST") {
				const body = (await request.json()) as SubmitTxRequest;
				const validationError = validateTxRequest(body);
				if (validationError) {
					return Response.json({ error: validationError }, { status: 400 });
				}

				// Get or create DO instance for this wallet address
				const stub = env.WALLET.getByName(address);
				const walletResponse = await stub.handleSubmitTransaction(
					address,
					body,
				);
				return Response.json({ ...walletResponse, wallet: address });
			}

			// POST /wallets/:address/reset - clear all state and re-sync from chain
			if (subPath === "/reset" && request.method === "POST") {
				const stub = env.WALLET.getByName(address);
				await stub.reset();
				return Response.json({ wallet: address, status: "reset" });
			}

			// POST /wallets/:address/poll - force-trigger alarm loop
			if (subPath === "/poll" && request.method === "POST") {
				const stub = env.WALLET.getByName(address);
				const result = await stub.poll();
				return Response.json({ wallet: address, ...result });
			}

			// GET /wallets/:address/status - get wallet status
			if (subPath === "/status" && request.method === "GET") {
				const stub = env.WALLET.getByName(address);
				const status = await stub.getStatus(address);
				return Response.json({ wallet: address, ...status });
			}

			const retryMatch = subPath.match(/^\/tx\/(\d+)\/retry$/);
			if (retryMatch && request.method === "POST") {
				const nonce = parseInt(retryMatch[1], 10);
				const body = (await request.json()) as { gasLimit?: unknown };
				const gasLimit = parseRetryGasLimit(body.gasLimit);
				if (gasLimit === null) {
					return Response.json(
						{
							error:
								"gasLimit must be a decimal string between 21000 and 16777216",
						},
						{ status: 400 },
					);
				}

				const stub = env.WALLET.getByName(address);
				const result = await stub.retryTransaction(nonce, gasLimit);
				if (result.status === "not_found") {
					return Response.json(
						{ error: "Transaction not found" },
						{ status: 404 },
					);
				}
				if (result.status === "already_submitted") {
					return Response.json(
						{ error: "Transaction has already been submitted" },
						{ status: 409 },
					);
				}
				return Response.json({ wallet: address, ...result });
			}

			const cancelMatch = subPath.match(/^\/tx\/(\d+)\/cancel$/);
			if (cancelMatch && request.method === "POST") {
				const nonce = parseInt(cancelMatch[1], 10);
				const body = (await request.json()) as { reason?: unknown };
				if (
					typeof body.reason !== "string" ||
					body.reason.length === 0 ||
					body.reason.length > 200
				) {
					return Response.json(
						{ error: "reason must be a string between 1 and 200 characters" },
						{ status: 400 },
					);
				}

				const stub = env.WALLET.getByName(address);
				const result = await stub.cancelTransaction(
					address,
					nonce,
					body.reason,
				);
				if (result.status === "not_found") {
					return Response.json(
						{ error: "Transaction not found" },
						{ status: 404 },
					);
				}
				if (result.status === "already_submitted") {
					return Response.json(
						{ error: "Transaction has already been submitted" },
						{ status: 409 },
					);
				}
				if (result.status === "not_queue_head") {
					return Response.json(
						{
							error:
								"Only the transaction at the head of the queue can be cancelled",
						},
						{ status: 409 },
					);
				}
				if (result.status === "submission_failed") {
					return Response.json(
						{ error: "Failed to submit cancellation transaction" },
						{ status: 502 },
					);
				}
				return Response.json({ wallet: address, ...result }, { status: 202 });
			}

			// GET /wallets/:address/txs - batch get transactions
			if (subPath === "/txs" && request.method === "GET") {
				const fromRaw = url.searchParams.get("from");
				const toRaw = url.searchParams.get("to");
				const from = fromRaw != null ? parseInt(fromRaw, 10) : undefined;
				const to = toRaw != null ? parseInt(toRaw, 10) : undefined;

				if (
					(from !== undefined && (isNaN(from) || from < 0)) ||
					(to !== undefined && (isNaN(to) || to < 0)) ||
					(from !== undefined &&
						to !== undefined &&
						(from > to || to - from > 99))
				) {
					return Response.json(
						{
							error:
								"Invalid range: 'from' and 'to' must be a positive range of 100 or less",
						},
						{ status: 400 },
					);
				}

				const stub = env.WALLET.getByName(address);
				const result = await stub.getTransactions(from, to);
				const transactions = result.transactions.map((transaction) => ({
					...serializeTransaction(transaction),
					wallet: address,
				}));
				return Response.json({
					wallet: address,
					transactions,
					availableRange: result.availableRange,
				});
			}

			// GET /wallets/:address/tx/:nonce - get specific transaction
			const txMatch = subPath.match(/^\/tx\/(\d+)$/);
			if (txMatch && request.method === "GET") {
				const nonce = parseInt(txMatch[1], 10);
				const stub = env.WALLET.getByName(address);
				const tx = await stub.getTransaction(nonce);
				if (!tx) {
					return Response.json(
						{ error: "Transaction not found" },
						{ status: 404 },
					);
				}
				return Response.json({
					wallet: address,
					...serializeTransaction(tx),
				});
			}
		}

		// Health check
		if (path === "/health") {
			return Response.json({ status: "ok" });
		}

		return Response.json({ error: "Not found" }, { status: 404 });
	},
};
