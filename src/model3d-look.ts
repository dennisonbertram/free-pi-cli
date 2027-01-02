/**
 * The looks a person chose for the parts of a 3D model. They stand in `name.look.json` beside `name.f3d.js`, so the model's
 * code is never rewritten for them. The Host, the checker and the 3D view all read and change them with these functions.
 * @module
 */

/** One part's choices. A field that is missing leaves the model's own look. `detail` is the strength of the surface, 0 to 2. */
export interface PartLook { color?: string; material?: string; detail?: number }
/** Choices by part name. A Map, because any text can be a part name, `__proto__` too. */
export type Looks = ReadonlyMap<string, PartLook>
/**
 * What to change for one part: a value sets the field, `null` takes the choice back, and a missing field stays as it is. A field
 * that `was` names too changes only while it still has that value, so Undo never takes back what someone else chose since.
 */
export interface LookChange extends LookFields { part: string; was?: LookFields }
interface LookFields { color?: string | null; material?: string | null; detail?: number | null }

/** The names in `model3d/materials.js`, which has no types. A test compares the two. */
export const MATERIAL_NAMES: readonly string[] = [
  'plastic', 'gloss', 'rubber', 'metal', 'chrome', 'wood', 'leather', 'fabric', 'ceramic', 'glass', 'screen', 'paper', 'stone',
]
/** Largest look file that is read or written, in bytes. */
export const MAX_LOOK_BYTES = 256 * 1024
const MAX_PARTS = 2000
const MAX_NAME = 300

const FIELDS: Readonly<Record<'color' | 'material' | 'detail', (value: unknown) => boolean>> = {
  color: value => typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value),
  material: value => typeof value === 'string' && MATERIAL_NAMES.includes(value),
  detail: value => typeof value === 'number' && value >= 0 && value <= 2,
}
const KEYS = ['color', 'material', 'detail'] as const

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isName = (name: unknown): name is string => typeof name === 'string' && name !== '' && name.length <= MAX_NAME
/** Whether every field is known and holds a value it may have. `empty` allows `null`. */
const isLook = (look: Record<string, unknown>, empty: boolean): boolean => Object.entries(look).every(([key, value]) =>
  Object.hasOwn(FIELDS, key) && (empty && value === null || FIELDS[key as keyof typeof FIELDS](value)))

/**
 * Read the text of a look file.
 * @param text - the file's text.
 * @returns the choices, or undefined when anything in the file is not as it must be.
 */
export function parseLooks(text: string): Looks | undefined {
  if (text.length > MAX_LOOK_BYTES) return undefined
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (!isObject(value)) return undefined
  // JSON.parse makes `__proto__` a plain property, and Object.entries lists it like any other.
  const rows = Object.entries(value)
  if (rows.length > MAX_PARTS || !rows.every(([name, look]) => isName(name) && isObject(look) && isLook(look, false))) return undefined
  return new Map(rows as [string, PartLook][])
}

/**
 * Write choices as the text of a look file.
 * @param looks - the choices.
 * @returns JSON with one part on each line.
 */
export function writeLooks(looks: Looks): string {
  const rows = [...looks].map(([name, look]) => `\n  ${JSON.stringify(name)}: ${JSON.stringify(look)}`)
  return rows.length === 0 ? '{}\n' : `{${rows.join(',')}\n}\n`
}

/**
 * Check a list of changes that came from the isolated viewer page.
 * @param value - untrusted value.
 * @returns the changes, or undefined when any of them is not as it must be.
 */
export function readChanges(value: unknown): LookChange[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PARTS) return undefined
  const good = value.every((change: unknown) => {
    if (!isObject(change)) return false
    const { part, was, ...look } = change
    return isName(part) && isLook(look, true) && (was === undefined || isObject(was) && isLook(was, true))
  })
  return good ? value as LookChange[] : undefined
}

/**
 * Lay changes over choices. Everything a change does not name stays.
 * @param looks - the choices now.
 * @param changes - what to change.
 * @returns the new choices. A part without any is left out.
 */
export function mergeLooks(looks: Looks, changes: readonly LookChange[]): Looks {
  const next = new Map(looks)
  for (const { part, was, ...change } of changes) {
    const now = next.get(part)
    const look = new Map(Object.entries(now ?? {}))
    for (const key of KEYS) {
      const value = change[key]
      if (value === undefined || was?.[key] !== undefined && (now?.[key] ?? null) !== was[key]) continue
      if (value === null) look.delete(key)
      else look.set(key, value)
    }
    if (look.size === 0) next.delete(part)
    else next.set(part, Object.fromEntries(look))
  }
  return next
}

/**
 * Find what leads from one set of choices to another.
 * @param from - the choices before.
 * @param to - the choices after.
 * @returns the changes, with only the fields that differ.
 */
export function diffLooks(from: Looks, to: Looks): LookChange[] {
  return [...new Set([...from.keys(), ...to.keys()])].flatMap((part) => {
    const was = from.get(part), is = to.get(part)
    const fields = KEYS.filter(key => was?.[key] !== is?.[key]).map(key => [key, is?.[key] ?? null])
    return fields.length === 0 ? [] : [{ part, ...Object.fromEntries(fields) as Omit<LookChange, 'part'> }]
  })
}
