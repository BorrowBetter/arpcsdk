import ky, { HTTPError, type RetryOptions } from "ky";
import { resolveToken } from "../auth";
import { getConfig } from "../config";

// ---------------------------------------------------------------------------
// Orval custom mutator (ky-backed).
//
// Every generated operation calls `customInstance<T>(config, options)`. We
// route all calls to the API gateway, attach the bearer token via a
// request hook (lazy auth — `resolveToken()` exchanges/refreshes as needed),
// retry idempotent calls on transient failures, and return a small
// { status, data, headers } wrapper WITHOUT throwing on non-2xx — the caller
// inspects status codes itself (202 + Retry-After on program, 400 on a UW/DRA
// gate, etc.).
// ---------------------------------------------------------------------------

// Shape Orval passes as the first arg (axios-style request config).
export interface RequestConfig {
	url: string;
	method: string;
	params?: Record<string, unknown>;
	data?: unknown;
	headers?: Record<string, string>;
	signal?: AbortSignal;
	responseType?: string;
}

export interface HttpResponse<T> {
	status: number;
	data: T;
	headers: Headers;
}

// GETs only: every write here mints or mutates server state (an envelope, a
// selection, a lead), and a retry after a response lost in transit would repeat
// it or come back as a terminal "already done" error.
const RETRY = {
	limit: 2,
	methods: ["get"],
	statusCodes: [408, 429, 500, 502, 503, 504],
} satisfies RetryOptions;

// ky errors carry the Request, auth header included. Keep name and message
// only; a `cause` would re-attach the original.
const sanitize = (error: unknown): Error => {
	const safe = new Error(
		error instanceof Error ? error.message : String(error),
	);
	safe.name = error instanceof Error ? error.name : "Error";
	return safe;
};

// Runs before every attempt, not just the first, so a retry never goes out on a
// token that lapsed during backoff. Sanitising here also keeps a token-exchange
// HTTPError from being mistaken for the gateway's response below.
const attachToken = async ({ request }: { request: Request }) => {
	const token = await resolveToken().catch((error) => {
		throw sanitize(error);
	});
	request.headers.set("Authorization", `Bearer ${token}`);
};

const parseBody = <T>(text: string | undefined): T => {
	try {
		return (text ? JSON.parse(text) : undefined) as T;
	} catch {
		// Non-JSON body (e.g. a gateway HTML error page on a transient 5xx). Hand
		// back the raw text so callers can inspect status/body themselves.
		return text as unknown as T;
	}
};

export const customInstance = async <T>(
	request: RequestConfig,
	options?: Partial<RequestConfig>,
): Promise<HttpResponse<T>> => {
	const { url, method, params, data, signal } = { ...request, ...options };
	// Merge headers from both sides — a per-call override (e.g. an
	// x-correlation-id in `options.headers`) must not drop the operation's
	// Content-Type. The bearer token is layered on last, below.
	const headers = { ...request.headers, ...options?.headers };

	const target = new URL(url, getConfig().urls.gateway);
	if (params) {
		for (const [key, value] of Object.entries(params)) {
			if (value !== undefined && value !== null)
				target.searchParams.set(key, String(value));
		}
	}

	let response: Response;
	try {
		response = await ky(target, {
			method,
			headers,
			hooks: { beforeRequest: [attachToken], beforeRetry: [attachToken] },
			...(data !== undefined ? { json: data } : {}),
			signal,
			// ky only retries on a thrown HTTPError, so the retryable statuses throw;
			// the catch below turns the last one back into a response.
			throwHttpErrors: (status) => RETRY.statusCodes.includes(status),
			retry: RETRY,
			// Some gateway calls (program generation in particular) can take well over ky's
			// 10s default to respond. Raise the per-request ceiling; the program poll loop
			// handles 202/Retry-After on top of this.
			timeout: 60_000,
		});
	} catch (error) {
		if (error instanceof HTTPError) {
			// ky has already consumed the body into `data`, parsed only when the
			// content-type says JSON.
			const { status, headers } = error.response;
			const body =
				typeof error.data === "string"
					? parseBody<T>(error.data)
					: (error.data as T);
			return { status, data: body, headers };
		}
		throw sanitize(error);
	}

	return {
		status: response.status,
		data: parseBody<T>(await response.text()),
		headers: response.headers,
	};
};
