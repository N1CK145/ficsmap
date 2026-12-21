import type { TFunction } from 'i18next';
import { stepUtilisation, utilisationBand, type PlanStep, type Purity } from '../../../shared/planner.js';
import type { RecipeIndex } from '../../../shared/recipes.js';
import type { BadgeTone } from '../../components/Badge.js';
import { buildingName } from './controls.js';
import { formatNumber, formatRate, itemName, type Lang } from './format.js';

/** "Alternate: Cast Screw" -> "Cast Screw"; the badge says it is an alternate. */
export const ALT_PREFIX = /^[^:]{1,16}:\s+/;

/** A compact badge of a step; `long` is its title and goes into the step's accessible name (`parts`, or `long`). */
export interface StepBadge { text: string; shards?: number; long: string; parts?: string[]; tone: BadgeTone }

export interface StepText {
  /** The item. */
  name: string;
  /** "4× Constructor", "Supplied from outside" or "From by-products". */
  made: string;
  /** "exact 3.5" when the count is rounded up. */
  exact?: string;
  /** The rate of the item (from by-products, for a covered step). */
  amount: string;
  /** A third line: the by-products, or why it is supplied from outside. */
  third?: string;
  /** Wanted rate, for the "Wanted" badge. */
  wanted?: string;
  /** Loop badge. */
  loop?: { text: string; long: string };
  /** How fully its buildings are used ("99.1 %", band by `utilisationBand`); none for a step without buildings. */
  use?: StepUse;
  badges: StepBadge[];
  /** Everything above as one sentence (the accessible name of a node). */
  label: string;
}

export interface StepUse {
  value: number;
  band: ReturnType<typeof utilisationBand>;
  /** "100 %", "99.1 %": never 100 % unless it is. */
  text: string;
  /** "Buildings used to 99.1 %". */
  long: string;
}

/** Whether a step needs buildings of its own, so the player can tick it off as built (not supplied from outside, not covered by by-products). */
export function buildable(step: Pick<PlanStep, 'choice' | 'machines'>): boolean {
  return step.choice.kind !== 'external' && step.machines > 1e-9;
}

/** A step's building use as text, or undefined for a step without buildings. */
export function stepUse(step: Pick<PlanStep, 'machines' | 'machinesCeil'>, lang: Lang, t: TFunction): StepUse | undefined {
  const value = stepUtilisation(step);
  if (value === undefined) return undefined;
  const band = utilisationBand(value);
  const shown = formatNumber(band === 'full' ? 100 : Math.min(99.9, Math.round(value * 1000) / 10), lang, 1);
  return { value, band, text: `${shown} %`, long: t('planner.use.long', { value: shown }) };
}

/**
 * What the diagram's node and the list's row say about a step: shown as text and badges, and as one sentence for the
 * accessible name. `defaultPurity` is the settings' one: only a purity that differs gets a badge. A step ticked off as
 * `built` gets a "Built" badge first.
 */
export function stepText(step: PlanStep, index: RecipeIndex, lang: Lang, t: TFunction, defaultPurity: Purity, built = false): StepText {
  const name = itemName(index, step.item, lang);
  const rate = (item: string, value: number) => formatRate(index, item, value, lang, t);
  const external = step.choice.kind === 'external';
  const covered = !external && step.machines < 1e-9;
  const exact = !external && !covered && Math.abs(step.machines - step.machinesCeil) > 1e-6
    ? t('planner.exact', { value: formatNumber(step.machines, lang, 3) }) : undefined;
  let made: string;
  if (external) made = t('planner.option.external');
  else if (covered) made = t('planner.diagram.covered');
  else made = t('planner.diagram.machines', { count: step.machinesCeil, name: buildingName(step, index, lang) ?? '' });
  const amount = rate(step.item, covered ? step.fromByproducts : step.rate);
  const byproducts = step.byproducts.filter(f => f.rate > 1e-9).map(f => ({ name: itemName(index, f.item, lang), amount: rate(f.item, f.rate) }));

  // The recipe (its name goes into the accessible name; an alternate gets a badge), or why it is supplied from outside.
  let how: { text: string; long: string; alt: boolean } | undefined;
  if (step.recipe) {
    const full = step.recipe.name[lang];
    const alt = step.recipe.alternate;
    const text = alt ? full.replace(ALT_PREFIX, '') : full;
    how = { text, long: alt ? t('planner.diagram.alternate', { recipe: text }) : full, alt };
  } else if (step.auto === 'loop') {
    how = { text: t('planner.diagram.autoLoop'), long: t('planner.autoLoop'), alt: false };
  }

  const badges: StepBadge[] = [];
  if (built && buildable(step)) badges.push({ text: t('planner.built.badge'), long: t('planner.built.long'), tone: 'success' });
  if (how?.alt) badges.push({ text: t('planner.diagram.alt'), long: how.long, parts: [], tone: 'accent' });
  if (step.purity && step.purity !== defaultPurity) {
    const text = t(`planner.purityOption.${step.purity}`);
    badges.push({ text, long: `${t('planner.panel.purity')}: ${text}`, tone: 'neutral' });
  }
  const clock = step.clock * 100;
  if (!external && (Math.abs(clock - 100) > 1e-6 || step.shards > 0)) {
    const parts = [t('planner.diagram.clockLong', { value: clock })];
    if (step.shards > 0) {
      const pressurizer = step.pressurizer ? index.data.wellPressurizer?.name[lang] : undefined;
      parts.push(pressurizer ? t('planner.shardsPressurizer', { count: step.shards, name: pressurizer }) : t('planner.shards', { count: step.shards }));
    }
    badges.push({ text: t('planner.diagram.clock', { value: clock }), shards: step.shards, long: parts.join(' · '), parts, tone: 'neutral' });
  }
  if (!covered && step.fromByproducts > 1e-9) {
    badges.push({ text: t('planner.diagram.byproducts'), long: t('planner.fromByproducts', { value: rate(step.item, step.fromByproducts) }), tone: 'success' });
  }

  const use = external ? undefined : stepUse(step, lang, t);
  const loop = step.cycle ? { text: t('planner.cycle'), long: t('planner.cycleHint') } : undefined;
  const third = step.auto === 'loop' ? how?.text : byproducts.map(b => `+ ${b.name} · ${b.amount}`).join(', ') || undefined;
  const wanted = step.targetRate > 0 ? rate(step.item, step.targetRate) : undefined;

  const needs = step.inputs.filter(f => f.rate > 1e-9).map(f => `${rate(f.item, f.rate)} ${itemName(index, f.item, lang)}`);
  const label = [
    wanted ? `${name} (${t('planner.diagram.wanted', { value: wanted })})` : name,
    exact ? `${made} (${exact})` : made,
    use?.long,
    external || covered ? amount : t('planner.diagram.makes', { value: amount }),
    byproducts.length > 0 ? `${t('planner.byproducts')}: ${byproducts.map(b => `${b.amount} ${b.name}`).join(', ')}` : undefined,
    how?.long,
    loop?.long,
    ...badges.flatMap(b => b.parts ?? [b.long]),
    needs.length > 0 ? t('planner.diagram.needs', { list: needs.join(', ') }) : undefined,
  ].filter(Boolean).join('; ');
  return { name, made, exact, amount, third, wanted, loop, use, badges, label };
}
