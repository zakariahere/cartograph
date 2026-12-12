import type { AddOn } from "@cartograph/core";
import { agentsReliability, agentsWith } from "@cartograph/addon-agents";
import { K as CQRS, cqrs, cqrsReliability } from "@cartograph/addon-cqrs";
import { K as KAFKA, kafka, kafkaReliability } from "@cartograph/addon-kafka";
import { K as MONGO, mongo, mongoReliability } from "@cartograph/addon-mongo";
import { reliability } from "@cartograph/addon-reliability";

/**
 * Every add-on built into this server. cartograph.json picks which ones a workspace enables.
 * This is the composition root: the only place that knows which domains meet. The reliability
 * lens reads the domains through their adapters, CQRS's bridges reach Kafka topics and Mongo
 * collections, and an agent's tools land as CQRS commands and Kafka records, because this file
 * says so. No add-on, and not the core, names another.
 */
export const AVAILABLE_ADDONS: readonly AddOn[] = [
  kafka,
  mongo,
  cqrs({ channels: [KAFKA.topic], stores: [MONGO.collection] }),
  agentsWith({ effects: [CQRS.command, KAFKA.topic], reads: [CQRS.query, CQRS.projection], triggers: [CQRS.event, KAFKA.topic] }),
  reliability([kafkaReliability, mongoReliability, cqrsReliability, agentsReliability]),
];
