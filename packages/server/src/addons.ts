import type { AddOn } from "@cartograph/core";
import { kafka } from "@cartograph/addon-kafka";

/** Every add-on built into this server. cartograph.json picks which ones a workspace enables. */
export const AVAILABLE_ADDONS: readonly AddOn[] = [kafka];
