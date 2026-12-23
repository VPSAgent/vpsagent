import assert from "node:assert/strict";
import { it } from "node:test";
import { appAddresses, cleanAddress, readAddressForm } from "../src/apps/addresses.ts";

const show = (domain: string) => ({ domain, redirect: false });
const forward = (domain: string) => ({ domain, redirect: true });

it("lists every address of an app, the main one first", () => {
  assert.deepEqual(appAddresses({ domain: null, extraDomains: [] }), []);
  // A server with an older version only sends the main address.
  assert.deepEqual(appAddresses({ domain: "a.com" }), ["a.com"]);
  assert.deepEqual(appAddresses({ domain: "a.com", extraDomains: [forward("www.a.com")] }), [
    "a.com",
    "www.a.com",
  ]);
});

it("accepts pasted links", () => {
  assert.equal(cleanAddress("  https://WWW.Blog.com/about?x=1 "), "www.blog.com");
  assert.equal(cleanAddress("blog.com"), "blog.com");
  assert.equal(cleanAddress("   "), "");
});

it("reads the form, leaves out empty lines and explains what is wrong", () => {
  assert.deepEqual(readAddressForm("blog.com", [forward("https://www.blog.com/"), show("  ")]), {
    domain: "blog.com",
    extraDomains: [forward("www.blog.com")],
  });
  assert.deepEqual(readAddressForm("", [show("")]), { domain: null, extraDomains: [] });
  assert.match(
    (readAddressForm(" ", [show("www.blog.com")]) as { problem: string }).problem,
    /main address first/,
  );
  assert.deepEqual(readAddressForm("blog.com", [show("a.com"), forward("A.com")]), {
    problem: "a.com is in the list twice.",
  });
  assert.ok("problem" in readAddressForm("blog.com", [forward("blog.com")]));
});
