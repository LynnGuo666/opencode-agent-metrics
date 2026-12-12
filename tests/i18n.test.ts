import { getMessages, resolveLocale } from "../src/i18n.ts"
import { test } from "node:test"
import assert from "node:assert/strict"

test("resolves supported locales and falls back to English", () => {
  assert.equal(resolveLocale("de-DE"), "de")
  assert.equal(resolveLocale("zh_CN"), "zh")
  assert.equal(resolveLocale("en-GB"), "en")
  assert.equal(resolveLocale("fr-FR"), "en")
  assert.equal(getMessages("fr").duration, "Total duration")
})
