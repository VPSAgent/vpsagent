import { join } from "@std/path";

const page = await Deno.readTextFile(join("static", "page.txt"));
Deno.serve({ port: 4200 }, () => new Response(page));
