# Measurements

Measured on 2026-12-10 against `dist/cartograph.mjs` over stdio, on the example model `shop`
(13 elements, 9 edges), Node v24.18.1, Windows. Rerun with `npm run build; node scripts/measure.mjs`.

## Output size per tool

Tokens are an estimate (characters / 4), not a tokenizer count. "Pretty JSON" is the same data as
`JSON.stringify(x, null, 2)`, the shape most MCP servers answer with.

| Call | Characters | Tokens (est.) | Pretty JSON, chars (tokens) | Saved |
| --- | ---: | ---: | ---: | ---: |
| `model_outline()` | 507 | ~127 | 1522 (~381) | 67% |
| `model_get(orders, depth=1)` | 300 | ~75 | 1685 (~422) | 82% |
| `model_query(edge=consumes, to=orders)` | 108 | ~27 | 427 (~107) | 75% |
| `model_query(kind=topic, where rf=3)` | 309 | ~78 | 1269 (~318) | 76% |
| `model_diff(sinceVersion=24)` | 114 | ~29 | - | - |
| `model_validate()` | 759 | ~190 | - | - |
| `kafka_check_ordering(orders)` | 325 | ~82 | - | - |

For scale: the whole model as pretty JSON is 5224 characters (~1306 tokens), and the
tool list Claude loads once (10 tools with schemas) is 8585 characters (~2147 tokens).

## Memory and startup

| What | Value |
| --- | ---: |
| Heap cap | `--max-old-space-size=96` |
| Startup to first answered request (spawn, load, `tools/list`) | 125 ms |
| RSS of an empty Node process, for reference | 56.6 MB |
| RSS idle (server up, no model loaded) | 70.4 MB |
| RSS after loading the example and answering 7 calls | 73.3 MB |

RSS is the Windows working set (`Get-Process`). Cartograph itself costs the difference to the empty
Node process; the rest is the Node runtime. `--max-semi-space-size=1` or `--lite-mode` save another 3 to 6 MB and
were not worth a slower path for now.

## Outputs

### `model_outline()`

```
shop v26 · 13 elements · 9 edges
[iot] "IoT"
 connector: es-sink "Elasticsearch sink"
 producer: iot-gw "IoT gateway"
 topic: iot-telemetry
[orders-domain] "Orders"
 connector: debezium-orders "Debezium source (orders DB)"
 producer: order-svc "Order service"
 topic: db.orders "db.orders (CDC)", orders
[payments-domain] "Payments"
 consumer_group: billing
 producer: payment-svc "Payment service"
 topic: billing.dlq, payments
[platform] "Platform"
 cluster: main "Main cluster"
 consumer_group: analytics
```

### `model_get(orders, depth=1)`

```
orders topic @orders-domain p=3 rf=2 ~isr=1 ret=7d ~cleanup=delete key=orderId order=per-key ~critical=false cluster=main
< consumes analytics consumer_group members=2
< consumes billing consumer_group members=4 iso=read_committed commit=sync
< produces order-svc producer "Order service" key=orderId
```

### `model_query(edge=consumes, to=orders)`

```
2 matches
analytics consumer_group members=2
billing consumer_group members=4 iso=read_committed commit=sync
```

### `model_query(kind=topic, where rf=3)`

```
4 matches
billing.dlq topic p=1 rf=3 isr=2 ret=30d cluster=main
db.orders topic "db.orders (CDC)" p=3 rf=3 isr=2 cleanup=compact key=orders.id cluster=main
iot-telemetry topic p=12 rf=3 isr=2 ret=3d key=deviceId cluster=main
payments topic p=6 rf=3 isr=2 key=paymentId order=per-key critical=true cluster=main
```

### `model_diff(sinceVersion=24)`

```
v24..v26 · 2 ops
@v25 example 2026-12-10 18:07Z
+ es-sink >consumes> iot-telemetry
+ billing.dlq >dlq_for> billing
```

### `model_validate()`

```
2 error · 2 warn · 0 info
E kafka.critical-durability iot-gw: critical producer with acks=1: a leader failover silently drops acknowledged records fix: acks=all, enable.idempotence=true
E kafka.txn-read-uncommitted analytics,payment-svc,payments: analytics reads payments with read_uncommitted while payment-svc writes it transactionally: aborted records get processed fix: isolation.level=read_committed on analytics
W kafka.idle-members billing,orders: 4 members for 3 partition(s) of orders: 1 member(s) idle fix: members=3, or partitions>=4 if the throughput needs it
W kafka.no-dlq analytics: no DLQ and no poison-message strategy: one bad record blocks its partition forever, or is lost fix: add a topic with dlq_for -> analytics, or set poison.strategy
```

### `kafka_check_ordering(orders)`

```
orders order=per-key key=orderId p=3
verdict: per-key order holds from writers to readers
ok   order-svc key=orderId
ok   analytics members=2 reads in partition order
warn billing parks or skips failed records (DLQ): later records of that key overtake them
note: adding partitions remaps keys; order breaks for keys in flight
```
