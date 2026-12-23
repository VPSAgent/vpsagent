export default {
  fetch: () => new Response("sample deno-export works\n"),
} satisfies Deno.ServeDefaultExport;
