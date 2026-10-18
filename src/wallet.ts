import { DurableObject } from "cloudflare:workers";
import {
	BaseError,
	createWalletClient,
	createPublicClient,
	http,
	encodeFunctionData,
	parseAbiItem,
	type AbiFunction,
	type Address,
	type Chain,
	type Hex,
	type HttpTransport,
	type PublicClient,
	type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import * as chains from "viem/chains";
import type { StoredTx, SubmitTxRequest, TxParams } from "./types";

export interface WalletEnv {
	RPC_URL: string;
	PRIVATE_KEYS: string;
	CHAIN_ID: string;
	MAX_SUBMITTED?: string;
	POLL_INTERVAL?: string;
	TX_RETENTION?: string;
}

interface WalletState {
	submittedNonce: number; // Last nonce submitted to chain
	confirmedNonce: number; // Last confirmed nonce
	lastDeletedNonce: number; // Last nonce we deleted tx records for
}

// Storage keys
const STATE_KEY = "state";
const PENDING_NONCE_KEY = "pendingNonce";
const TX_PREFIX = "tx:";
const ADDRESS_KEY = "address";

const DEFAULT_MAX_SUBMITTED = 3;
const DEFAULT_POLL_INTERVAL = 2_000;
const DEFAULT_TX_RETENTION = 50;
const MAX_LOGGED_ERROR_LENGTH = 2_000;

type RetryTransactionResult =
	| {
			nonce: number;
			gasLimit: string;
			status: "pending";
	  }
	| {
			nonce: number;
			status: "not_found" | "already_submitted";
	  };

type CancelTransactionResult =
	| {
			hash: Hex;
			nonce: number;
			status: "submitted";
	  }
	| {
			nonce: number;
			status:
				| "not_found"
				| "already_submitted"
				| "not_queue_head"
				| "submission_failed";
	  };

function getErrorMessage(error: unknown): string {
	if (error instanceof BaseError) {
		return [error.shortMessage, error.details].filter(Boolean).join(": ");
	}
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

function serializeError(error: unknown): Record<string, unknown> {
	const message = getErrorMessage(error);
	return {
		name: error instanceof Error ? error.name : "Error",
		message: message.slice(0, MAX_LOGGED_ERROR_LENGTH),
		truncated: message.length > MAX_LOGGED_ERROR_LENGTH,
	};
}

export class WalletDurableObject extends DurableObject<WalletEnv> {
	private walletClient: WalletClient<
		HttpTransport,
		Chain,
		PrivateKeyAccount
	> | null = null;
	private publicClient: PublicClient | null = null;

	private getChain(): Chain {
		if (!this.env.CHAIN_ID) {
			throw new Error("CHAIN_ID environment variable is required");
		}
		const chainId = Number(this.env.CHAIN_ID);
		const chain = Object.values(chains).find((item) => item.id === chainId);
		if (!chain) {
			throw new Error(`Unsupported CHAIN_ID ${this.env.CHAIN_ID}`);
		}
		return chain;
	}

	private getClients(walletAddress: string) {
		if (!this.walletClient || !this.publicClient) {
			const chain = this.getChain();
			const transport = http(this.env.RPC_URL);

			const keys = this.env.PRIVATE_KEYS.split(",").map((k) => k.trim());
			const myKey = keys.find(
				(k) =>
					privateKeyToAccount(k as Hex).address.toLowerCase() ===
					walletAddress.toLowerCase(),
			);

			if (!myKey) {
				throw new Error(`No private key found for wallet ${walletAddress}`);
			}

			const account = privateKeyToAccount(myKey as Hex);

			this.walletClient = createWalletClient({
				account,
				chain,
				transport,
			});

			this.publicClient = createPublicClient({
				chain,
				transport,
			});
		}
		return {
			walletClient: this.walletClient!,
			publicClient: this.publicClient!,
		};
	}

	async alarm(): Promise<void> {
		// Read stored address for alarm context
		const walletAddress = await this.ctx.storage.get<string>(ADDRESS_KEY);
		if (!walletAddress) return;
		await this.processNextPendingTx(walletAddress);
	}

	async handleSubmitTransaction(
		walletAddress: string,
		body: SubmitTxRequest,
	): Promise<{ nonce: number; status: string }> {
		// Encode calldata before claiming a nonce so malformed input doesn't leave gaps
		let calldata: Hex | undefined = body.data;
		if (body.abi) {
			const abiItem = parseAbiItem(`function ${body.abi}`) as AbiFunction;
			calldata = encodeFunctionData({
				abi: [abiItem],
				functionName: abiItem.name,
				args: body.args ?? [],
			});
		}

		// Store address for alarm to use
		await this.ctx.storage.put(ADDRESS_KEY, walletAddress.toLowerCase());

		const nonce = await this.getAndIncrementNonce(walletAddress);

		const params: TxParams = {
			to: body.to,
			value: body.value ? BigInt(body.value) : undefined,
			data: calldata,
			gas: body.gasLimit ? BigInt(body.gasLimit) : undefined,
		};

		const storedTx: StoredTx = {
			nonce,
			params,
			createdAt: Date.now(),
		};

		await this.ctx.storage.put(`${TX_PREFIX}${nonce}`, storedTx);

		// If no alarm running, process immediately; otherwise let the alarm handle it
		await this.ensureAlarmScheduled(100);

		return {
			nonce,
			status: "pending",
		};
	}

	async getStatus(walletAddress: string): Promise<{
		pendingNonce: number;
		submittedNonce: number;
		confirmedNonce: number;
		queueDepth: number;
		inFlight: number;
	}> {
		const state = await this.getOrInitState(walletAddress);
		const pendingNonce =
			(await this.ctx.storage.get<number>(PENDING_NONCE_KEY)) ??
			state.submittedNonce + 1;

		return {
			pendingNonce,
			submittedNonce: state.submittedNonce,
			confirmedNonce: state.confirmedNonce,
			queueDepth: pendingNonce - state.confirmedNonce - 1,
			inFlight: state.submittedNonce - state.confirmedNonce,
		};
	}

	async poll(): Promise<{ status: string }> {
		const walletAddress = await this.ctx.storage.get<string>(ADDRESS_KEY);
		if (!walletAddress) {
			return { status: "not_initialized" };
		}
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.setAlarm(Date.now() + 100);
		return { status: "ok" };
	}

	async retryTransaction(
		nonce: number,
		gasLimit: bigint,
	): Promise<RetryTransactionResult> {
		const transactionKey = `${TX_PREFIX}${nonce}`;
		const transaction = await this.ctx.storage.get<StoredTx>(transactionKey);

		if (!transaction) {
			return { nonce, status: "not_found" };
		}
		if (transaction.hash) {
			return { nonce, status: "already_submitted" };
		}

		transaction.params.gas = gasLimit;
		delete transaction.error;

		await this.ctx.storage.put(transactionKey, transaction);
		await this.ctx.storage.setAlarm(Date.now() + 100);

		return {
			nonce,
			gasLimit: gasLimit.toString(),
			status: "pending",
		};
	}

	async cancelTransaction(
		walletAddress: string,
		nonce: number,
		reason: string,
	): Promise<CancelTransactionResult> {
		const transactionKey = `${TX_PREFIX}${nonce}`;
		const [transaction, state] = await Promise.all([
			this.ctx.storage.get<StoredTx>(transactionKey),
			this.getOrInitState(walletAddress),
		]);

		if (!transaction) {
			return { nonce, status: "not_found" };
		}
		if (transaction.hash) {
			return { nonce, status: "already_submitted" };
		}
		if (nonce !== state.submittedNonce + 1) {
			return { nonce, status: "not_queue_head" };
		}

		const hash = await this.skipNonce(walletAddress, nonce);
		if (hash === "0x") {
			return { nonce, status: "submission_failed" };
		}

		transaction.hash = hash;
		transaction.error = `cancelled: ${reason}`;
		state.submittedNonce = nonce;

		await this.ctx.storage.put({
			[transactionKey]: transaction,
			[STATE_KEY]: state,
		});
		await this.ctx.storage.setAlarm(Date.now() + 100);

		return { hash, nonce, status: "submitted" };
	}

	async getTransaction(
		nonce: number,
	): Promise<(StoredTx & { status: string }) | null> {
		const tx = await this.ctx.storage.get<StoredTx>(`${TX_PREFIX}${nonce}`);
		if (!tx) return null;

		const state = await this.ctx.storage.get<WalletState>(STATE_KEY);
		return { ...tx, status: this.computeStatus(tx, nonce, state) };
	}

	async getTransactions(
		from?: number,
		to?: number,
	): Promise<{
		transactions: (StoredTx & { status: string })[];
		availableRange: { from: number; to: number } | null;
	}> {
		const state = await this.ctx.storage.get<WalletState>(STATE_KEY);
		const pendingNonce = await this.ctx.storage.get<number>(PENDING_NONCE_KEY);

		// No transactions exist yet
		if (!state && pendingNonce == null) {
			return { transactions: [], availableRange: null };
		}

		// Bounds of what actually exists in storage
		const lowerBound = state ? state.lastDeletedNonce + 1 : 0;
		const upperBound = pendingNonce != null ? pendingNonce - 1 : lowerBound;

		// Clamp caller-provided range to actual stored bounds
		const rangeStart = Math.max(from ?? lowerBound, lowerBound);
		const rangeEnd = Math.min(to ?? upperBound, upperBound);

		// Cap at 100 nonces per request
		const cappedEnd = Math.min(rangeEnd, rangeStart + 99);

		if (cappedEnd < rangeStart) {
			return {
				transactions: [],
				availableRange: { from: lowerBound, to: upperBound },
			};
		}

		const keys = [];
		for (let nonce = rangeStart; nonce <= cappedEnd; nonce++) {
			keys.push(`${TX_PREFIX}${nonce}`);
		}

		const entries = await this.ctx.storage.get<StoredTx>(keys);
		const transactions: (StoredTx & { status: string })[] = [];

		for (let nonce = rangeStart; nonce <= cappedEnd; nonce++) {
			const tx = entries.get(`${TX_PREFIX}${nonce}`);
			if (tx) {
				transactions.push({
					...tx,
					status: this.computeStatus(tx, nonce, state),
				});
			}
		}

		return {
			transactions,
			availableRange: { from: lowerBound, to: upperBound },
		};
	}

	private computeStatus(
		tx: StoredTx,
		nonce: number,
		state: WalletState | undefined,
	): string {
		if (tx.error) return "error";
		if (state && nonce <= state.confirmedNonce) return "confirmed";
		if (tx.hash) return "submitted";
		return "pending";
	}

	async reset(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	async skipNonce(walletAddress: string, nonce: number): Promise<Hex> {
		try {
			const { walletClient } = this.getClients(walletAddress);

			// Send 0-value self-transfer to cancel the stuck tx
			return await walletClient.sendTransaction({
				to: walletAddress as Address,
				value: 0n,
				nonce,
			});
		} catch (err) {
			console.log(
				"Error submitting skip txn",
				JSON.stringify({
					wallet: walletAddress,
					nonce,
					error: serializeError(err),
				}),
			);
			return "0x";
		}
	}

	private async getAndIncrementNonce(walletAddress: string): Promise<number> {
		const pendingNonce = await this.ctx.storage.get<number>(PENDING_NONCE_KEY);
		if (pendingNonce != null) {
			await this.ctx.storage.put(PENDING_NONCE_KEY, pendingNonce + 1);
			return pendingNonce;
		}

		const { publicClient } = this.getClients(walletAddress);
		return await this.ctx.blockConcurrencyWhile(async () => {
			const chainNonce = await publicClient.getTransactionCount({
				address: walletAddress as Address,
			});
			await this.ctx.storage.put(PENDING_NONCE_KEY, chainNonce + 1);
			return chainNonce;
		});
	}

	private async getOrInitState(walletAddress: string): Promise<WalletState> {
		const state = await this.ctx.storage.get<WalletState>(STATE_KEY);
		if (state) return state;

		const { publicClient } = this.getClients(walletAddress);
		const chainNonce = await publicClient.getTransactionCount({
			address: walletAddress as Address,
		});
		const lastConfirmed = chainNonce - 1;

		const newState: WalletState = {
			submittedNonce: lastConfirmed,
			confirmedNonce: lastConfirmed,
			lastDeletedNonce: lastConfirmed,
		};

		await this.ctx.storage.put(STATE_KEY, newState);
		return newState;
	}

	private async processNextPendingTx(walletAddress: string): Promise<void> {
		const { walletClient, publicClient } = this.getClients(walletAddress);
		const maxSubmitted = this.env.MAX_SUBMITTED
			? parseInt(this.env.MAX_SUBMITTED)
			: DEFAULT_MAX_SUBMITTED;

		const state = await this.getOrInitState(walletAddress);

		// Step 1: Check chain for confirmations
		const chainNonce = await publicClient.getTransactionCount({
			address: walletAddress as Address,
		});
		const lastConfirmedOnChain = chainNonce - 1;

		if (lastConfirmedOnChain > state.confirmedNonce) {
			state.confirmedNonce = lastConfirmedOnChain;
			await this.cleanupOldTxs(state);
		}
		if (state.submittedNonce < state.confirmedNonce) {
			state.submittedNonce = state.confirmedNonce;
		}

		// Step 2: Submit new txs up to MAX_SUBMITTED in flight
		const inFlight = state.submittedNonce - state.confirmedNonce;
		const canSubmit = Math.max(0, maxSubmitted - inFlight);
		const lastNonceToSubmit = state.submittedNonce + canSubmit;

		for (
			let nonce = state.submittedNonce + 1;
			nonce <= lastNonceToSubmit;
			nonce++
		) {
			const tx = await this.ctx.storage.get<StoredTx>(`${TX_PREFIX}${nonce}`);
			if (!tx) break;

			try {
				const hash = await walletClient.sendTransaction({
					to: tx.params.to,
					data: tx.params.data,
					value: tx.params.value ? BigInt(tx.params.value) : undefined,
					gas: tx.params.gas ? BigInt(tx.params.gas) : undefined,
					nonce: tx.nonce,
				});

				tx.hash = hash;
				await this.ctx.storage.put(`${TX_PREFIX}${nonce}`, tx);
				state.submittedNonce = nonce;
			} catch (err) {
				const errMsg = getErrorMessage(err);
				console.log(
					"Error submitting txn",
					JSON.stringify({
						wallet: walletAddress,
						nonce,
						to: tx.params.to,
						calldataBytes: tx.params.data ? (tx.params.data.length - 2) / 2 : 0,
						value: tx.params.value?.toString(),
						gas: tx.params.gas?.toString(),
						error: serializeError(err),
					}),
				);
				if (this.isRetriableError(errMsg)) {
					// Retriable error - break and try again next alarm
					break;
				} else {
					// Non-retriable error - skip this tx and continue
					console.log(`Skipping nonce ${nonce} due to non-retriable error`);
					const hash = await this.skipNonce(walletAddress, nonce);
					if (hash == "0x") {
						break;
					}
					tx.hash = hash;
					tx.error = `skipped: ${errMsg}`;
					await this.ctx.storage.put(`${TX_PREFIX}${nonce}`, tx);
					state.submittedNonce = nonce;
				}
			}
		}

		// Save state
		await this.ctx.storage.put(STATE_KEY, state);

		// Reschedule if there's still work to do
		const pendingNonce =
			(await this.ctx.storage.get<number>(PENDING_NONCE_KEY)) ??
			state.submittedNonce + 1;
		if (pendingNonce - 1 !== state.confirmedNonce) {
			const pollInterval = this.env.POLL_INTERVAL
				? parseInt(this.env.POLL_INTERVAL)
				: DEFAULT_POLL_INTERVAL;
			await this.ensureAlarmScheduled(pollInterval);
		}
	}

	private async ensureAlarmScheduled(interval: number): Promise<void> {
		const currentAlarm = await this.ctx.storage.getAlarm();
		if (!currentAlarm) {
			await this.ctx.storage.setAlarm(Date.now() + interval);
		}
	}

	private async cleanupOldTxs(state: WalletState): Promise<void> {
		const retention = this.env.TX_RETENTION
			? parseInt(this.env.TX_RETENTION)
			: DEFAULT_TX_RETENTION;

		const deleteBelow = state.confirmedNonce - retention;
		const start = state.lastDeletedNonce + 1;

		const keys: string[] = [];
		for (let nonce = start; nonce < deleteBelow; nonce++) {
			keys.push(`${TX_PREFIX}${nonce}`);
		}

		if (keys.length > 0) {
			await this.ctx.storage.delete(keys);
			state.lastDeletedNonce = deleteBelow - 1;
		}
	}

	private isRetriableError(errMsg: string): boolean {
		const retriablePatterns = [
			// Network connectivity issues
			/timeout/i, // Request timed out
			/etimedout/i, // Connection timed out
			/econnreset/i, // Connection reset by peer
			/econnrefused/i, // Connection refused by server
			/enotfound/i, // DNS lookup failed
			/socket hang up/i, // Connection closed unexpectedly

			// Rate limiting
			/429/, // HTTP 429 Too Many Requests
			/too many requests/i, // Rate limit exceeded
			/rate limit/i, // Generic rate limiting

			// RPC node issues
			/503/, // HTTP 503 Service Unavailable
			/502/, // HTTP 502 Bad Gateway
			/service unavailable/i, // Node temporarily down
			/header not found/i, // Node is syncing
			/missing trie node/i, // Node is pruning or syncing

			// Mempool issues
			/already known/i, // Tx already in mempool (actually ok, treat as success)
			/txpool.*full/i, // Node mempool at capacity

			// Gas price issues (can retry with higher gas)
			/underpriced/i, // Gas price too low to replace existing tx
			/less than block base fee/i, // Gas price below current base fee
		];

		return retriablePatterns.some((p) => p.test(errMsg));
	}
}
