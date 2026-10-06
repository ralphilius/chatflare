// Module resolution hook: redirect the Workers-only `cloudflare:workers`
// specifier to the local stub so worker classes load under node --test.
export async function resolve(specifier, context, next) {
  if (specifier === "cloudflare:workers") {
    return {
      url: new URL("./cloudflare-workers-stub.mjs", import.meta.url).href,
      shortCircuit: true,
    };
  }
  return next(specifier, context);
}
