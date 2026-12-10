import type { AddOn } from "@cartograph/core";
import { kafka, kafkaReliability } from "@cartograph/addon-kafka";
import { reliability } from "@cartograph/addon-reliability";

/**
 * Every add-on built into this server. cartograph.json picks which ones a workspace enables.
 * This is the composition root: the only place that knows which domains the reliability lens
 * reads, so neither the core nor the lens ever names one.
 */
export const AVAILABLE_ADDONS: readonly AddOn[] = [kafka, reliability([kafkaReliability])];
