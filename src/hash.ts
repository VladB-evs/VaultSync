/** SHA-256 hex digest of a string or binary buffer (Web Crypto, works on desktop and mobile). */
export async function sha256Hex(data: string | ArrayBuffer): Promise<string> {
	const bytes =
		typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
