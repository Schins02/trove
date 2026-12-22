// Secrets are not declared in wrangler.jsonc, so `wrangler types` does not emit them.
declare namespace Cloudflare {
  interface Env {
    API_TOKEN: string;
  }
}
interface Env {
  API_TOKEN: string;
}
