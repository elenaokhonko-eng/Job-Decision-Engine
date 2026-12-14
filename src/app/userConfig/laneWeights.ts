/**
 * Lane weights of `lane_intent` (ADR 0002 decision 4). The file may leave `lane_weights` out. Then the engine splits
 * 100 equally across the enabled lanes, in whole numbers, and any remainder goes one point at a time to the lanes in
 * registry order (config/lanes/registry.yml). When the file gives weights, they must name exactly the enabled lanes
 * and total 100. Publishing (a later change) stores the resolved weights, so leaving them out does not change the
 * stored revision. The enabled set is an argument: `deriveEnabledLanes` does not exist yet. Pure.
 */
import { TARGET_LANE_KEYS, type TargetLaneKey } from "../../policy/laneIntentContracts.js";

export type LaneWeights = Partial<Record<TargetLaneKey, number>>;
export type ResolvedLaneWeights = { ok: true; weights: LaneWeights; source: "GIVEN" | "DEFAULT" } | { ok: false; problems: string[] };

const isLane = (key: string): key is TargetLaneKey => (TARGET_LANE_KEYS as readonly string[]).includes(key);

/**
 * @param enabledLanes the derived enabled lanes, each once.
 * @param given `lane_intent.lane_weights` from the file, or undefined when it was left out.
 * @param registryOrder lane keys in registry order (config/lanes/registry.yml); the remainder goes in this order and
 *   the result is keyed in it. Default: the order of `enabledLanes`. Every enabled lane must be in it.
 * Problems are fixed sentences that name lane keys (engine content) and never a value of the file.
 */
export function resolveLaneWeights(
  enabledLanes: readonly string[],
  given?: Readonly<Record<string, number>>,
  registryOrder: readonly string[] = enabledLanes,
): ResolvedLaneWeights {
  const problems: string[] = [];
  if (enabledLanes.length === 0) return { ok: false, problems: ["No lane is enabled, so there is nothing to weigh."] };
  for (const lane of enabledLanes) if (!isLane(lane)) problems.push(`${lane} is not a target lane.`);
  if (new Set(enabledLanes).size !== enabledLanes.length) problems.push("An enabled lane is listed twice.");
  for (const lane of enabledLanes) {
    if (!registryOrder.includes(lane)) problems.push(`${lane} is not in the lane registry order.`);
  }
  if (problems.length > 0) return { ok: false, problems };
  const enabled = registryOrder.filter((lane) => enabledLanes.includes(lane)) as TargetLaneKey[];

  if (given !== undefined) {
    const entries = Object.entries(given);
    for (const [lane] of entries) if (!isLane(lane)) problems.push(`${lane} is not a target lane.`);
    for (const lane of enabled) if (!(lane in given)) problems.push(`${lane} is enabled and has no weight.`);
    for (const [lane] of entries) if (isLane(lane) && !enabled.includes(lane)) problems.push(`${lane} has a weight but is not enabled.`);
    for (const [lane, weight] of entries) {
      if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0 || weight > 100) problems.push(`The weight of ${lane} is not a number from 0 to 100.`);
    }
    if (problems.length === 0) {
      const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
      if (total !== 100) problems.push(`Lane weights must total 100; they total ${total}.`);
    }
    if (problems.length > 0) return { ok: false, problems };
    return { ok: true, source: "GIVEN", weights: Object.fromEntries(enabled.map((lane) => [lane, given[lane]!])) as LaneWeights };
  }

  const share = Math.floor(100 / enabled.length);
  const remainder = 100 - share * enabled.length;
  return {
    ok: true,
    source: "DEFAULT",
    weights: Object.fromEntries(enabled.map((lane, index) => [lane, share + (index < remainder ? 1 : 0)])) as LaneWeights,
  };
}
