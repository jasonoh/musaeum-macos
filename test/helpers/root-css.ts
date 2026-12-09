import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * `src/index.css`'s `:root` block, read the one way every theme test reads it.
 *
 * The default palette lives in that block (CLAUDE.md: `:root` is the palette's
 * default, `@theme` its shape), and several tests pin something against it:
 * `derive.test.ts`'s AC1.4 holds it to the pre-change literals, `store.test.ts`'s
 * D1 holds `MUSAEUM_DEFAULT_TOKENS` to it, `css.test.ts` holds the apply path to
 * it, and `reader-palette.test.ts` takes AC5.2's default from it. They each used
 * to carry their own copy of this parse; one copy means a change to the block's
 * syntax breaks them all together instead of leaving one reading a stale shape.
 *
 * Lives under `test/` because that is the one tree both `tsconfig.web.json` and
 * `tsconfig.node.json` include, so `src` and `electron` tests can share it.
 */

const ROOT_CSS = join(process.cwd(), 'src', 'index.css')

function rootBlock(): string {
  const css = readFileSync(ROOT_CSS, 'utf8')
  const block = css.match(/:root\s*\{([\s\S]*?)\}/)
  if (!block) throw new Error('src/index.css has no :root block')
  return block[1]!
}

/** `:root`'s custom properties, keyed by name (`--ink-950` → `'13 11 9'`). */
export function rootVars(): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const m of rootBlock().matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[m[1]!] = m[2]!.trim()
  }
  return vars
}

/**
 * `:root`'s declared scheme: the one thing in that block that is not a custom
 * property, so it is read out of the block rather than out of the var map.
 */
export function rootColorScheme(): string {
  const scheme = rootBlock().match(/color-scheme\s*:\s*([a-z]+)\s*;/)
  if (!scheme) throw new Error(':root declares no color-scheme')
  return scheme[1]!
}
