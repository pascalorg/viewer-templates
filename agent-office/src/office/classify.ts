import type { GraphNode } from './graph.ts'
import type { Recipe } from './recipe.ts'

/* What a piece of furniture is, as far as an office of agents cares: somewhere to work, to sit,
   to meet, to rest, to play. Read first from the structured words a thing carries (a procedural
   recipe's function tags and category, a catalog asset's tags and category), then from what it is
   called. Pascal keeps no fixed list of kinds, so this is a word table, most specific first. */

export type FurnitureKind =
  | 'desk' | 'chair' | 'armchair' | 'sofa' | 'conference-table' | 'coffee-table' | 'game-table' | 'table'
  | 'display' | 'server' | 'coffee' | 'treadmill' | 'fitness' | 'storage' | 'plant' | 'rug'
  | 'toilet' | 'sink' | 'bed' | 'other'

const TABLE: [FurnitureKind, RegExp][] = [
  ['conference-table', /\b(conference|meeting|boardroom|board room) tables?\b/],
  ['coffee-table', /\b(coffee|side|end|cocktail) tables?\b/],
  ['game-table', /\b(game tables?|ping ?pong|table tennis|pool tables?|billiards?|foosball|baby ?foot)\b/],
  ['desk', /\b(\w*desks?|workstations?|work stations?|bureaux?)\b/],
  ['armchair', /\b(arm ?chairs?|accent chairs?|lounge chairs?|club chairs?|recliners?|fauteuils?|bean ?bags?|poufs?|(sun |deck )?loungers?|deck ?chairs?|chaises? longues?|transats?)\b/],
  ['sofa', /\b(sofas?|couch(es)?|settees?|loveseats?|canapes?|sectionals?|daybeds?)\b/],
  ['chair', /\b(\w*chairs?|stools?|chaises?)\b/],
  ['server', /\b(server racks?|servers?|racks?|data cent(er|re)|nas)\b/],
  ['coffee', /\b(coffee (bars?|machines?|makers?|stations?)|espresso|cafe bars?|kitchenettes?)\b/],
  ['display', /\b(displays?|tvs?|televisions?|monitors?|screens?|projectors?|whiteboards?)\b/],
  ['treadmill', /\b(treadmills?|tapis de course)\b/],
  ['fitness', /\b(fitness|gym|weights?|dumbbells?|yoga|exercise|rowers?|exercise bikes?|benches)\b/],
  ['toilet', /\b(toilets?|wc|urinals?)\b/],
  ['sink', /\b(sinks?|vanit(y|ies)|basins?|lavabos?)\b/],
  ['bed', /\b(beds?|lits?)\b/],
  ['rug', /\b(rugs?|carpets?|tapis|mats?)\b/],
  ['plant', /\b(plants?|trees?|ficus|planters?|plantes?)\b/],
  ['storage', /\b(bookshel(f|ves)|bookcases?|shel(f|ves)|shelving|cabinets?|storage|wardrobes?|credenzas?|lockers?|drawers?)\b/],
  ['table', /\b(tables?|counters?)\b/],
  ['chair', /\bseating\b/],
]

export const normalize = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function kindFromWords(text: string): FurnitureKind | null {
  const t = normalize(text)
  if (!t) return null
  for (const [kind, re] of TABLE) if (re.test(t)) return kind
  return null
}

export type Classified = { kind: FurnitureKind; from: 'tags' | 'name' | 'none' }

/** What an item is: its structured tags first, then its names. */
export function classifyItem(node: GraphNode): Classified {
  const recipe = node.recipe as Recipe | undefined
  const tags = [
    ...(recipe?.classification?.functionTags ?? []),
    recipe?.classification?.category ?? '',
    ...(node.asset?.tags ?? []),
    node.asset?.category ?? '',
  ].join(' ')
  // all the tags at once, read in the table's order: "mat fitness" is fitness, "server rack storage" a server
  const tagged = kindFromWords(tags)
  if (tagged) return { kind: tagged, from: 'tags' }
  const named = kindFromWords(`${recipe?.name ?? ''} ${node.asset?.name ?? ''}`) ?? kindFromWords(node.name ?? '')
  return named ? { kind: named, from: 'name' } : { kind: 'other', from: 'none' }
}

/** Kinds an agent walks over or pushes aside: they never block a path. */
export const WALK_OVER = new Set<FurnitureKind>(['rug', 'chair'])
