import { describe, expect, test } from "bun:test"
import { cardCatalog, catalog } from "../src/catalog"

describe("the starting set for a graphics card", () => {
  test("names only models its engine can run, each with the exact file to fetch", () => {
    for (const entry of cardCatalog) {
      expect(entry.repo).not.toMatch(/mlx|mflux/i)
      expect(entry.variant).toBeTruthy()
    }
  })

  test("covers the jobs the Mac's list covers, but for those bunker-setup installs a model for", () => {
    const roles = (list: typeof catalog) => new Set(list.map((entry) => entry.role))
    const installed = new Set(["image", "speech-to-text", "text-to-speech"])
    expect([...roles(cardCatalog)].toSorted()).toEqual(
      [...roles(catalog)].filter((role) => !installed.has(role)).toSorted(),
    )
  })
})
