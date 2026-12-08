/**
 * Security headers for every response from packages/server (MS-L1).
 * HSTS is always advertised. Behind Render's TLS terminator the process
 * itself speaks HTTP, so the header still applies to the public HTTPS URL.
 * preload is omitted on purpose: this is a small devnet service and we
 * should not put the hostname on the HSTS preload list.
 */
import { createHash } from "node:crypto";
import { OVERVIEW_CSS } from "./overview-page.mjs";

export const HSTS = "max-age=31536000";
export const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";

/** sha256 of the exact <style> body, so the page does not need 'unsafe-inline'. */
export function cssHash(css = OVERVIEW_CSS) {
  return `sha256-${createHash("sha256").update(css, "utf8").digest("base64")}`;
}

/**
 * The overview page has no scripts and no style="" attributes.
 * One static <style> block is allowed by its sha256. form-action and
 * base-uri do not fall back to default-src, so they are set explicitly.
 */
export function htmlCsp(css = OVERVIEW_CSS) {
  return [
    "default-src 'none'",
    `style-src '${cssHash(css)}'`,
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export const HTML_CSP = htmlCsp();

const COMMON = {
  "strict-transport-security": HSTS,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export function securityHeaders(contentType = "application/json; charset=utf-8") {
  const isHtml = String(contentType).toLowerCase().includes("text/html");
  return {
    ...COMMON,
    "content-security-policy": isHtml ? HTML_CSP : JSON_CSP,
  };
}
