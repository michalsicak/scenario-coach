/* Study content. Rubric kinds: D decision, M mechanism, P proof, X failure case, F fix.
   src = docs.databricks.com pages the facts were checked against (Dec 23-24, 2026).
   note = anything that was NOT confirmed on the docs. */
const DOCS = 'https://docs.databricks.com/aws/en/';
const DAYS = [
 {d:'2026-12-23', t:'Open questions', s:''},
 {d:'2026-12-24', t:'Auto Loader and VARIANT', s:'Light day: evolution, rescued data, changing JSON'},
 {d:'2026-12-25', t:'Data Vault on paper', s:'Optional sketch, pen and paper'},
 {d:'2026-12-26', t:'Lakeflow pipelines', s:'Expectations, AUTO CDC, full refresh', p:1},
 {d:'2026-12-27', t:'Streaming internals', s:'Checkpoints, watermarks, state', p:1},
 {d:'2026-12-28', t:'Modeling', s:'Vault, star, metric views, Genie Agent'},
 {d:'2026-12-29', t:'Performance', s:'Pruning, clustering, spill, warehouse sizing', p:1},
 {d:'2026-12-30', t:'Maintenance and erasure', s:'Purge, VACUUM, retention, backup'},
 {d:'2026-12-31', t:'Governance', s:'ABAC, tags, lineage, audit', p:1},
 {d:'2027-01-01', t:'Platform design', s:'Layout, cost, permission-aware search design'},
 {d:'2027-01-02', t:'Release engineering', s:'Bundles, tests, CI/CD, rollback', p:1},
 {d:'2027-01-03', t:'Permission-aware AI Search', s:'Build it, then break it', p:1},
 {d:'2027-01-04', t:'Hiring manager mock', s:'Say it out loud'}
];
const CARDS = [
{id:'row-explosion', day:0, h:'Billed usage tripled', hold:1,
 q:`usage_events has 20M rows. After a join to customer_plans, the result has 60M rows and total billed usage has tripled. No task is much slower than the others, and nobody changed the query.

What happened? How do you prove it with one query? How do you fix it, and why is DISTINCT not the answer?`,
 r:[['D','Row explosion: customer_plans now has several rows per join key, so the join is many-to-many. Not skew'],
    ['M','Each usage row is emitted once per matching plan row. Even task times fit, because the fan-out is spread over all keys'],
    ['P','One query: GROUP BY the join key on customer_plans HAVING COUNT(*) > 1'],
    ['F','Restore one match per event: join on validity dates as of the event time, or pick the current plan row, and enforce uniqueness upstream'],
    ['X','DISTINCT hides the cause: it merges genuinely identical events, and keeps duplicates whenever the plan columns differ']],
 a:`The data changed, not the query. customer_plans went from one row per customer to about three, most likely because plan history was loaded into it. Every usage event now matches three plan rows, so 20M becomes 60M and SUM(units) triples. Nothing is skewed, because every customer fans out by about the same factor, so task times stay even.

I prove it on the dimension, not the fact: SELECT customer_id, COUNT(*) FROM customer_plans GROUP BY customer_id HAVING COUNT(*) > 1.

The fix is to join at the right grain: customer_id plus event_time >= valid_from AND event_time < valid_to. Then I add a uniqueness check on the plan table so the load fails before billing does.

DISTINCT is wrong twice. If the three plan rows differ in price or dates, the output rows differ and DISTINCT removes nothing. If two real events are identical, it deletes revenue.`,
 dq:'You add the validity-date join and now get 20.4M rows. What is left to find, and how?',
 da:'Overlapping validity windows. Some customers have two plan rows whose date ranges both cover the event. Self-join customer_plans on customer_id where a.valid_from < b.valid_to and b.valid_from < a.valid_to and the rows differ. Also check for fewer than 20M: gaps in validity silently drop events in an inner join, so use a left join and count nulls.',
 src:[]},

{id:'rerun-doubled', day:0, h:'The rerun doubled revenue',
 q:`The nightly job loads yesterday's usage into fact_billing. It failed at the last step, an engineer clicked rerun, and it went green. In the morning yesterday's revenue is exactly double.

Why? How do you prevent it, and how do you repair today's table?`,
 r:[['D','The write is not idempotent: a blind append ran twice'],
    ['M','Delta made each append atomic, but ACID covers one table commit, not the whole job. The first append had already committed before the later step failed'],
    ['P','DESCRIBE HISTORY shows two WRITE commits for the same date, or a COUNT per event_id shows 2'],
    ['F','Make reruns safe: MERGE on event_id, or replace exactly the date slice (replaceWhere), with the date passed as a parameter'],
    ['X','Repair with care: RESTORE also undoes any later good commits, and MERGE on a source with duplicate keys fails or needs dedupe first']],
 a:`The first run appended yesterday's rows and committed. A later task then failed. Delta guarantees that the append is all or nothing, but it knows nothing about the job around it, so the rerun appended the same rows again.

DESCRIBE HISTORY shows two appends, and grouping by event_id shows two of each.

To prevent it, the write has to give the same result whether it runs once or five times. For a daily slice I overwrite only that date with replaceWhere. For late or changing events I MERGE on event_id. The run date is a job parameter, never current_date(), so a rerun two days later still loads the right day.

To repair, I overwrite that date from silver. RESTORE is only safe if nothing else has committed since.`,
 dq:'You switch to MERGE on event_id. The source batch itself contains the same event twice, and the event is new. What happens?',
 da:'Both source rows go down the NOT MATCHED branch, so both are inserted and you still have a duplicate. MERGE only complains when several source rows match the same existing target row. Deduplicate the source first, for example with ROW_NUMBER over event_id ordered by ingest time.',
 src:['tables/history','sql/language-manual/delta-merge-into'], note:'The docs confirm the error for several matches. That unmatched duplicates are all inserted is general Delta knowledge.'},

{id:'al-evolution', day:1, h:'The 2 AM schema failure',
 q:`Auto Loader reads JSON usage events into bronze with default settings. At 2 AM the product team ships a new field, cached_tokens. The stream dies with UnknownFieldException. The on-call engineer restarts it and it works, so they call it a glitch.

Was it a glitch? What happened to the data, and how should this run in production?`,
 r:[['D','Not a glitch: this is the default mode, addNewColumns, working as designed'],
    ['M','Auto Loader first adds the new column to the stored schema at the schema location, then fails the stream. The restart reads the updated schema'],
    ['F','Run it as a job with automatic retries, so the planned failure heals in one restart'],
    ['X','No data is lost, but without retries bronze stops and every downstream table goes stale. Existing column types are not changed'],
    ['P','Alert on repeated failures, not the first one, and review what columns were added']],
 a:`It was the default behaviour. When no schema is supplied, the evolution mode is addNewColumns. On an unknown field, Auto Loader adds the column to the end of its stored schema and then stops the stream with UnknownFieldException. The batch did not commit, so nothing is lost. On restart it reads the new schema and processes the same files with the new column.

So failing is the signal, and the restart is part of the design. In production the stream runs as a job with retries. I alert if it fails several times in a row, since that means something else is wrong.

If a schema change must never stop the stream, I use rescue mode: new fields go to _rescued_data and the stream keeps running. The price is that somebody has to look there. If a change needs human approval, failOnNewColumns stays down until the schema is updated.`,
 dq:'You supply your own schema instead. What is the default now, and why is it more dangerous?',
 da:'The default becomes none. New columns are ignored, the stream does not fail, and nothing is rescued unless you set rescuedDataColumn. You lose the field with no signal at all. addNewColumns is not allowed with a full schema, but you can pass your types as schema hints and keep evolution on.',
 src:['ingestion/cloud-object-storage/auto-loader/schema']},

{id:'al-rescued', day:1, h:'Green pipeline, falling revenue',
 q:`Bronze is healthy: no failures, row counts normal. But billed tokens dropped 8% on Tuesday. One customer's SDK started sending tokens as "1200 tok" instead of 1200. Your schema hint says tokens is BIGINT.

Where did the values go? How would you have caught it, and how do you recover?`,
 r:[['M','The value does not fit BIGINT, so tokens is NULL and the original value sits in _rescued_data with the source file path'],
    ['X','SUM ignores NULL, so revenue falls silently while row counts stay normal'],
    ['P','Monitor the share of rows where _rescued_data IS NOT NULL, by customer and SDK version'],
    ['F','Parse the value out of _rescued_data into silver, then recompute the affected dates. No re-ingestion is needed'],
    ['D','Put a rule in front of billing: rows with rescued billing fields go to quarantine, not into the total']],
 a:`The row arrived, but the value did not fit the hinted type. Auto Loader keeps the mismatch in _rescued_data as JSON, together with the file path, and leaves tokens empty. SUM skips NULL, so the pipeline is green and the money is wrong.

Row counts will never catch this. I track the percentage of rows with a non-null _rescued_data per customer, and alert when it moves off its baseline. For billing I go further: a missing tokens value is quarantined, because an unknown quantity must not count as zero.

Recovery is cheap, since the original value is in bronze. I extract it from _rescued_data, clean "1200 tok" to 1200, and re-run the affected dates into silver with an idempotent write.`,
 dq:'Would addNewColumnsWithTypeWidening have solved it?',
 da:'No. It widens compatible types such as int to long or float to double. A change such as int to string is not a widening, so the value still goes to the rescued data column. That mode is also listed as Public Preview.',
 src:['ingestion/cloud-object-storage/auto-loader/schema']},

{id:'variant-map', day:1, h:'VARIANT, MAP or string?',
 q:`Each usage event carries a metadata JSON. Customers put anything in it: nested objects, numbers, arrays, and new keys every week. Analysts filter on a few keys, mostly metadata.model and metadata.region.

STRING, MAP<STRING,STRING>, STRUCT or VARIANT? Defend the choice, and say what it costs you.`,
 r:[['D','VARIANT for the payload, with the few hot keys also promoted to typed columns'],
    ['M','VARIANT stores a parsed binary form that keeps each value\'s own type and nesting. STRING is parsed again on every query'],
    ['M','MAP forces one value type for all keys, so nested values and numbers turn into strings. STRUCT needs a schema change per new key'],
    ['M','Shredding stores frequent fields as real Parquet columns, so reading metadata.model does not read the whole blob'],
    ['X','Limits: VARIANT cannot be a partition or clustering key, and cannot be used in GROUP BY, ORDER BY or DISTINCT without extracting and casting']],
 a:`VARIANT. The structure is unknown and changes weekly, and the values have mixed types.

A STRING keeps everything but is parsed on every read. A STRUCT is fastest but needs a schema change for each new key. A MAP looks flexible, but every value must have the same type, so numbers, arrays and nested objects collapse into strings. MAP fits when keys vary and all values really are one type, such as labels.

VARIANT is parsed once on write and keeps types and nesting. With shredding, common fields are stored as separate Parquet columns, which cuts the I/O for metadata.model.

The cost is what I cannot do with the column itself: no partitioning, no clustering, no GROUP BY or DISTINCT on it. So I promote model and region to typed columns, cluster on those, and leave the long tail in VARIANT.`,
 dq:'You enable shredding on a table that already holds two years of events. Queries are no faster. Why?',
 da:'Enabling it only affects data written afterwards. Rewrite the existing files with REORG TABLE t APPLY (SHRED VARIANT). Also check the runtime: reading and writing shredded tables needs DBR 17.3 or above. VARIANT values inside arrays or maps are not shredded at all.',
 src:['tables/features/variant','tables/features/variant-shredding','semi-structured/variant-json-diff']},

{id:'al-overwrite', day:1, h:'The corrected file that never arrived',
 q:`A partner drops usage_2026_12_20.json into S3. The next day they fix an error and upload the corrected file under the same name. Your bronze table still shows the old numbers. A colleague suggests setting cloudFiles.allowOverwrites to true.

Why was the fix ignored, and is the suggestion good?`,
 r:[['M','Auto Loader records each discovered file in a RocksDB store inside the checkpoint, and by default processes each file once'],
    ['X','allowOverwrites = true reprocesses the whole file, so every row that did not change arrives a second time'],
    ['X','In file notification mode it can even ingest the same version twice'],
    ['D','Prefer immutable files: ask for a new name or a version suffix per correction'],
    ['F','If overwrites are unavoidable, treat bronze as append-only history and dedupe in silver on the business key, latest file wins']],
 a:`Auto Loader remembers files, not contents. Each path it has seen is recorded in RocksDB in the checkpoint, and with the default allowOverwrites = false it is processed exactly once. The same name means already done.

Turning on allowOverwrites does pick up the new version, but it reloads the entire file. Unchanged rows come in again, so exactly-once is now my problem. In file notification mode the same version can even be ingested twice, because the event time and the modification time can differ.

My first choice is a contract with the partner: files are immutable, corrections get a new name. If I cannot get that, I accept the reload in bronze, keep file path and modification time on each row, and let silver keep the latest row per event_id.`,
 dq:'The corrected file removes ten events that were wrong. Does your silver dedupe handle that?',
 da:'No. Dedupe keeps the latest version of keys that exist; it never notices keys that are missing. You need file-level replacement: treat the newest version of each file as the full truth for its scope, and delete silver rows from the older version that are absent in the new one.',
 src:['ingestion/cloud-object-storage/auto-loader/faq','ingestion/cloud-object-storage/auto-loader/']},

{id:'vault-sketch', day:2, h:'Sketch the billing vault', paper:1,
 q:`Pen and paper, 15 minutes. Customers come from the CRM and from the billing system. Customers subscribe to plans, plans change price, and usage events arrive all day.

Draw a raw Data Vault: hubs, links and satellites, with the key columns in each. Mark where history lives.`,
 r:[['D','Hubs hold only business keys: hub_customer, hub_plan. Links hold relationships: link_subscription'],
    ['M','Satellites hold attributes and history, one per source and rate of change: sat_customer_crm, sat_customer_billing, sat_plan_price'],
    ['M','Every table has a hash key, load date and record source, and satellites add a hash diff to detect change'],
    ['D','Usage is an event: a non-historized (transactional) link, not a hub with a satellite that never changes'],
    ['X','You marked the risk: the two systems use different customer IDs, so a same-as link or a business mapping is needed, not a guess in the raw vault']],
 a:`Two hubs: hub_customer (customer_hk, customer business key, load_date, record_source) and hub_plan. They carry no attributes.

link_subscription joins the two hash keys. Its own satellite, sat_subscription, holds start and end dates, because the relationship has history too.

Satellites hold all descriptive data. I split customers by source, sat_customer_crm and sat_customer_billing, so one source loading late never blocks or overwrites the other. sat_plan_price holds price versions. Each row has the parent hash key, load_date, record_source and a hash diff.

Usage events never change once written, so they go in a transactional link with customer, plan, event_id, time and units.

The hard part is identity. CRM and billing use different IDs, so I load both keys as they are and connect them with a same-as link. The matching rule lives in the business vault, where it can change without reloading raw data.`,
 dq:'Turn the page over. From memory: which parts can load in parallel, and why?',
 da:'All of them. Hash keys are computed from the business key, so a link or satellite does not have to look up a generated ID in the hub first. That is the main reason for hash keys over sequences. The price is that a satellite may briefly exist before its hub row, so checks run after the load, not during it.',
 src:[], note:'Data Vault is a modeling method, not a Databricks feature, so there is no docs page behind this answer.'},

{id:'expect-writes', day:3, h:'Expectation passed, invoice wrong',
 q:`Your silver table has CONSTRAINT valid_units EXPECT (units >= 0). The pipeline is green. Finance finds an invoice with minus 40,000 units.

How is that possible? Redesign it for a billing pipeline where you can neither lose rows nor invoice bad ones.`,
 r:[['M','A plain EXPECT only warns: the bad row is written to the target and counted in the metrics'],
    ['D','DROP ROW removes the row and logs a count; FAIL UPDATE stops the update and rolls the table transaction back'],
    ['F','Quarantine: compute an is_quarantined flag, then split valid and invalid rows into two outputs. Nothing is lost'],
    ['X','DROP on billing data loses revenue with only a number as evidence. FAIL lets one bad row block all customers'],
    ['P','Alert on quarantine volume, and reconcile: rows in = valid + quarantined']],
 a:`EXPECT without an ON VIOLATION clause is a measurement, not a gate. The row was written, the violation was counted, and nobody looked at the metric.

There are three behaviours. Warn keeps the row. DROP ROW removes it before the target and logs how many. FAIL UPDATE fails and rolls back.

For billing neither extreme works. Dropping loses the evidence, and failing lets one broken client stop every invoice. So I quarantine. One step evaluates the rules and sets is_quarantined. Valid rows flow to silver, the others to a quarantine table with the reason and source file. Once fixed, they are replayed through the same rules.

I keep FAIL UPDATE for conditions that mean the whole batch is wrong, such as a duplicate primary key. And I check that rows in equals valid plus quarantined.`,
 dq:'You add a validation table that fails when keys are duplicated. Gold is still updated with duplicates. Why?',
 da:'A failing check table does not block its siblings. In a triggered pipeline one failing flow does not fail parallel flows. Put the validation in a separate pipeline and make the gold task depend on it in a job.',
 src:['ldp/expectations','ldp/expectation-patterns']},

{id:'auto-cdc-order', day:3, h:'The customer who came back',
 q:`A CDC feed sends customer changes. A DELETE for customer 42 arrives with sequence 10. Five minutes later a delayed UPDATE for 42 arrives with sequence 8. You run your own MERGE that applies changes in arrival order.

What does the table show? What does AUTO CDC do differently, and what does it need from you?`,
 r:[['X','Your MERGE brings a deleted customer back: the late UPDATE finds no row and inserts it'],
    ['M','AUTO CDC orders by SEQUENCE BY, not by arrival, so sequence 8 is recognised as older than 10 and ignored'],
    ['M','To compare against a deleted row it must remember it: a tombstone is kept for a limited time and hidden by a view'],
    ['D','You must supply keys, a sortable non-null sequence, and APPLY AS DELETE WHEN'],
    ['X','Ties and very late events are still your risk: use STRUCT(ts, id) to break ties, and size tombstone retention to the maximum delay']],
 a:`With arrival-order MERGE, the DELETE removes 42, then the old UPDATE finds nothing and inserts it again. A deleted customer is back, which is a privacy incident as well as a data error.

AUTO CDC sorts by the column in SEQUENCE BY. Sequence 8 is older than 10, so it is dropped. That only works because the deleted row is remembered: a tombstone stays in the underlying table for a while, and the view you query hides it.

From me it needs the key, a sequence column that is sortable and never null, and APPLY AS DELETE WHEN op = 'DELETE'. I choose STORED AS SCD TYPE 1 or 2; type 1 is the default.

The sequence must come from the source, such as a log position. Two changes in the same millisecond tie, so I use STRUCT(commit_ts, log_position).`,
 dq:'An UPDATE arrives after the tombstone has been cleaned up. What happens, and which knob controls it?',
 da:'Nothing remembers the delete any more, so the row can be inserted again. pipelines.cdc.tombstoneGCThresholdInSeconds sets how long tombstones are kept. Set it above the longest delay your feed can have.',
 src:['ldp/cdc','ldp/developer/ldp-sql-ref-apply-changes-into'], note:'The docs page describes tombstones for SCD type 2. The default retention was not stated there.'},

{id:'scd2-asof', day:3, h:'Write it: price as of the event', code:1,
 q:`Live coding, 6 minutes, no autocomplete. On paper or in the box.

dim_plan was built by AUTO CDC as SCD type 2 with __START_AT and __END_AT (event-time sequence). Write SQL for billed amount per customer per day, pricing each usage event at the plan price that was valid when it happened. Late events must not vanish.`,
 r:[['D','Join on customer_id AND event_time >= __START_AT AND event_time < __END_AT'],
    ['M','The current row has __END_AT IS NULL, and you handled it: OR __END_AT IS NULL, or COALESCE to a far date'],
    ['M','Half-open interval: >= start and < end. BETWEEN would match two versions at the boundary'],
    ['X','LEFT JOIN, so events with no valid plan show up as unpriced and are not lost'],
    ['P','A check: output event count equals input event count, and a count of unpriced events']],
 a:`SELECT u.customer_id,
       DATE(u.event_time) AS usage_date,
       SUM(u.units * p.unit_price) AS billed,
       COUNT_IF(p.customer_id IS NULL) AS unpriced_events
FROM usage_events u
LEFT JOIN dim_plan p
  ON  u.customer_id = p.customer_id
  AND u.event_time >= p.__START_AT
  AND (u.event_time < p.__END_AT OR p.__END_AT IS NULL)
GROUP BY ALL;

Three things to say while writing it. The interval is half-open, so a price change at midnight matches exactly one version. The current version has a null end, and forgetting that drops all of today's usage. The left join keeps events with no plan visible, because an inner join would hide lost revenue.

Then the check: COUNT(*) before and after the join must be equal.`,
 dq:'The customer changes their email address and dim_plan gets a new version. Is billing affected?',
 da:'The amounts stay right, because the new version has the same price and the windows still do not overlap. But history grows with noise and the join gets heavier. Use TRACK HISTORY ON * EXCEPT (email) so that such a change updates the current row in place.',
 src:['ldp/cdc']},

{id:'full-refresh', day:3, h:'Someone clicked full refresh',
 q:`Bronze is a streaming table that reads Kafka with 7 days of retention. It holds 14 months of usage. An engineer changes a column type, gets an error, and clicks "Full refresh all" to make it go away.

What have you lost, what else breaks, and how do you make this impossible?`,
 r:[['M','A full refresh truncates the streaming table and clears its checkpoints, then reads from the start of what the source still has'],
    ['X','Kafka only has 7 days, so about 14 months of bronze are gone from the table'],
    ['X','Downstream streaming tables fail or need their own full refresh, and gold now shows a hole'],
    ['F','Block it: pipelines.reset.allowed = false on bronze, and land raw events in object storage as a replay source'],
    ['F','Recover quickly: older table versions are recoverable only until VACUUM removes their files']],
 a:`A full refresh is not a re-run. It truncates the table, deletes the checkpoints and starts again from the beginning of the source. For a files source that may be fine. For Kafka the beginning is seven days ago, so fourteen months are gone.

Downstream streaming tables read from bronze and break when it is truncated, so the damage spreads to silver and gold.

First response: stop the pipeline and stop maintenance, because the old files still exist until VACUUM removes them, by default after 7 days. Then recover the old version into a separate table.

Prevention has three layers. Set pipelines.reset.allowed to false on bronze. Keep raw events in object storage so a rebuild never depends on Kafka. And keep bronze types loose, as strings or VARIANT, so that type changes happen in silver, which is safe to rebuild.`,
 dq:'When is a materialized view the better choice for silver, in light of this?',
 da:'When its source is fully available and the result must always equal the query over that source. A materialized view recomputes, so updates and deletes upstream are reflected without special handling. The cost is compute when it cannot refresh incrementally. A streaming table processes each row once, which suits large append-only data.',
 src:['ldp/full-refresh-st','ldp/gdpr','ldp/properties']},

{id:'exactly-once', day:4, h:'Crash between write and commit',
 q:`A stream uses foreachBatch to append each micro-batch to fact_usage. The cluster dies after the Delta append has committed, but before the stream records the batch as done.

Walk through the restart step by step. Is this exactly once? What would make it so?`,
 r:[['M','The checkpoint writes the planned offsets before the batch and a commit marker after it. The marker is missing, so the same batch runs again with the same batchId'],
    ['X','The append runs twice, so there are duplicates. foreachBatch gives at-least-once only'],
    ['F','For Delta: set txnAppId and txnVersion = batchId. Delta sees that version and skips the replay'],
    ['F','Or make the write itself idempotent, for example MERGE on event_id'],
    ['X','If you delete the checkpoint, batch IDs restart at 0. With the same txnAppId, Delta skips new data as already written']],
 a:`Before a batch starts, the stream writes its offsets to the checkpoint. After it finishes, it writes a commit entry. On restart it finds offsets for batch 57 but no commit, so it runs batch 57 again with exactly the same input.

My append had already committed, so those rows are now in the table twice. foreachBatch only promises at least once. Exactly once needs two halves: a source that can replay, and a sink that ignores the replay.

For Delta I add txnAppId, a fixed name for this stream, and txnVersion, which is the batchId. Delta stores the last version per app in its log and skips a batch it has already seen. MERGE on event_id also works, but costs a join per batch.

The trap is the checkpoint. If I reset it, batch IDs start from 0 again, and Delta quietly skips them as old. A new checkpoint needs a new txnAppId.`,
 dq:'Inside one foreachBatch you write to table A and table B. The crash comes between them. What state are you in?',
 da:'A has batch 57 and B does not. There is no transaction across the two. On replay, with txnAppId and txnVersion on both writes, A skips and B writes, so they converge. Without them A is duplicated. Databricks recommends separate streams for separate sinks anyway, because writes inside one foreachBatch run one after the other.',
 src:['structured-streaming/foreach','structured-streaming/delta-lake']},

{id:'watermark-late', day:4, h:'The hour that stays too low',
 q:`You compute hourly usage per customer with a 10-minute watermark, append mode. A mobile SDK buffers events when the phone is offline and sends them hours later. Finance says hourly totals are always slightly below the raw count.

Explain exactly how the watermark moves and when a row is dropped. What do you change?`,
 r:[['M','Watermark = highest event time seen so far minus 10 minutes. It moves with event time, not the clock, and never goes back'],
    ['M','When it passes the end of a window, append mode emits the window once and its state is deleted'],
    ['X','An event later than that is dropped without an error. Events within the threshold are guaranteed; later ones are not'],
    ['P','numRowsDroppedByWatermark in the state operator metrics shows how many'],
    ['D','A longer watermark means more state and later results. Better for billing: fast approximate stream plus a batch or MERGE that corrects from bronze']],
 a:`The stream tracks the maximum event time it has seen. The watermark is that value minus ten minutes, updated at the end of each batch for use in the next.

Once the watermark passes 11:00, the 10-to-11 window is final. In append mode it is written once and its state is removed. An event from 10:20 that arrives at 14:00 has nowhere to go and is dropped. No error is raised; only numRowsDroppedByWatermark goes up.

One phone with its clock in the future can push the watermark ahead and make everybody else late, so I filter impossible event times first.

I would not set a 24-hour watermark. In append mode every hour would then come out a day late. The dashboard keeps a short watermark. Billing is computed from bronze, which has every event, with a daily job that recalculates recent days and MERGEs the result.`,
 dq:'You join two streams. One goes quiet overnight and results stop. Why, and is changing the policy safe?',
 da:'Each input has its own watermark, and the query uses the minimum by default. The quiet stream does not advance, so the global watermark freezes and no window closes. Setting spark.sql.streaming.multipleWatermarkPolicy to max unblocks it, but drops data from the slower stream. It is a trade of correctness for latency.',
 src:['structured-streaming/watermarks','structured-streaming/deduplication'].slice(0,1)},

{id:'dedupe-state', day:4, h:'The dedupe that ate the cluster',
 q:`To remove duplicate events, the stream calls dropDuplicates(["event_id"]). It worked in testing. After five weeks batches take ten times longer and executors run out of memory.

What is growing? Give two designs that fix it and say which duplicates each one misses.`,
 r:[['M','Without the event-time column in the key, state is never evicted: every event_id ever seen stays in the state store'],
    ['F','dropDuplicatesWithinWatermark(["event_id"]) with a watermark: state is kept only for the watermark delay'],
    ['F','Or dedupe at the sink: an insert-only MERGE on event_id, or AUTO CDC'],
    ['X','Within-watermark misses duplicates that arrive further apart than the delay. Adding event_time to dropDuplicates misses retries with a new timestamp'],
    ['D','For billing: short watermark dedupe for cheap retries, MERGE at silver as the guarantee']],
 a:`The state store. To know whether an event_id is new, the stream must remember every one it has seen. dropDuplicates on event_id alone has no time information, so nothing is ever removed.

The first fix is dropDuplicatesWithinWatermark. With a 1-hour watermark a key is kept until an hour after its first event time and then evicted. It catches client retries, and the timestamps may differ. It misses a duplicate that comes a day later.

The second fix is to use the target table as memory. An insert-only MERGE on event_id catches duplicates of any age, because the table holds all keys. It costs a join per batch, so the target should be clustered to let that join skip files.

I would use both: the cheap filter in the stream, and the MERGE as the guarantee.`,
 dq:'Someone wants to fix the slowness by raising spark.sql.shuffle.partitions and restarting. What happens?',
 da:'Nothing. For a stateful query the partition count is fixed when the checkpoint is created, because state is split by it. You need a new checkpoint, or on DBR 18 LTS and above, on-demand state repartitioning.',
 src:['structured-streaming/deduplication','structured-streaming/stateful-streaming'], srcFix:{'structured-streaming/deduplication':'https://docs.databricks.com/gcp/en/structured-streaming/deduplication'}},

{id:'source-delete', day:4, h:'One DELETE, stream down',
 q:`Silver streams from bronze_usage. Support runs DELETE FROM bronze_usage WHERE customer_id = 42 for a privacy request. The silver stream fails on the next batch. A colleague adds skipChangeCommits and it runs again. "Fixed."

Why did it fail, and what is now wrong?`,
 r:[['M','A Delta streaming source expects appends. A DELETE rewrites or modifies existing files, and the stream cannot express that as new rows'],
    ['M','skipChangeCommits ignores every commit that updates or deletes, and processes only appends'],
    ['X','Customer 42 is still in silver and gold. The privacy request is not done, and now nothing complains'],
    ['F','Run the delete in each downstream streaming table as well, or fully refresh them if the source still has history'],
    ['D','Or stream the change data feed, or make downstream a materialized view, so that deletes flow through']],
 a:`Streaming from Delta means reading new files as new rows. A DELETE is not an append, so Spark stops rather than guess.

skipChangeCommits tells the stream to ignore any commit that changes existing data. It is a sensible setting, and Databricks recommends it for most such streams. But it does exactly what it says: the delete is skipped. Customer 42 remains in silver, in gold and in every extract, and there is no error to remind us.

So it is one half of a procedure. The erasure job deletes from bronze, then from every downstream streaming table by key, and materialized views pick it up on refresh. A final query proves that the count for customer 42 is zero in each table.

If deletes are frequent, I would design for them: read the change data feed and apply it with AUTO CDC.`,
 dq:'An UPDATE and new INSERTs are in the same MERGE commit on bronze. What does skipChangeCommits do with the inserts?',
 da:'It skips the whole transaction, including the inserted rows, because the unit is the commit. A source maintained by MERGE is therefore a poor fit. Use the change data feed for it.',
 src:['structured-streaming/delta-lake','ldp/gdpr'], note:'That inserts in a mixed MERGE commit are skipped follows from the documented per-transaction rule. It was not stated in those words.'},

{id:'star-grain', day:5, h:'Design the billing fact',
 q:`Finance wants revenue by customer, plan, model and month. Usage has 2B events a month. Credits are issued per invoice, not per event, and one invoice covers many models.

Choose the fact tables and their grain. Then explain how a report shows revenue after credits by model without lying.`,
 r:[['D','State the grain in one sentence before columns: for example one row per customer, model and hour, or per event'],
    ['D','Two facts: usage at fine grain, and invoice adjustments at invoice grain. Do not store credits on usage rows'],
    ['M','Joining the two facts directly repeats each credit for every usage row. Aggregate both to a shared grain first, then join on conformed dimensions'],
    ['F','Credits by model need an allocation rule, such as pro rata by gross revenue, agreed with finance and stored as its own column'],
    ['X','Rounding and unallocated credits: the parts must sum to the invoice, so keep a remainder row and reconcile']],
 a:`I start with the grain. fact_usage is one row per customer, plan, model and hour, built from the events, which stay in silver. fact_invoice_adjustment is one row per invoice and credit. They share dim_customer and dim_date.

I never join them row to row. A 100-dollar credit joined to 5,000 usage rows becomes 500,000 dollars. I aggregate each to customer and month first, then join.

By model, there is no true answer in the data: the credit was given for an invoice, not a model. So it is a business rule. I propose pro rata by gross revenue, get finance to approve it, and store it as allocated_credit next to the original. The report can show both.

And it must reconcile. Allocated credits sum to the invoice credit to the cent, with rounding placed on the largest line.`,
 dq:'Where does this star sit if you also have a Data Vault?',
 da:'On top of it. The vault is the integrated, auditable history, and the star is a rebuildable view for consumption. If the allocation rule changes, you rebuild the star from the vault without loading anything from the sources again.',
 src:[], note:'Dimensional modeling practice, not a Databricks feature.'},

{id:'metric-ratio', day:5, h:'Two dashboards, two margins',
 q:`Two dashboards show gross margin for Q4: 41% and 47%. Both read the same gold table, which has a margin_pct column per customer per day. One dashboard uses AVG(margin_pct).

What is wrong, and how does a metric view fix it when a normal view does not?`,
 r:[['X','AVG of a ratio weights a 10-dollar customer the same as a 10-million-dollar one'],
    ['M','A ratio must be computed after aggregation: SUM(margin) / SUM(revenue) at whatever grain is asked for'],
    ['M','A normal view fixes the grain when it is written. A metric view stores the formula, and MEASURE() evaluates it at the query\'s GROUP BY'],
    ['F','Define margin once as a measure in Unity Catalog, remove margin_pct from gold, and point both dashboards at it'],
    ['X','A metric view does not protect you from a bad join: if a dimension join is not many-to-one, measures are wrong']],
 a:`AVG(margin_pct) is an average of averages. Small customers count as much as large ones, so 47% is not the margin of anything.

The right number is SUM(revenue - cost) / SUM(revenue), computed at the level being displayed. That is why I cannot store it: every level needs its own calculation.

A normal view has to choose its GROUP BY. If I aggregate by customer and day, the dashboard must aggregate again and falls into the same trap. A metric view separates the two. It stores the measure as an expression with no fixed level, and SELECT region, MEASURE(gross_margin) GROUP BY region evaluates it for regions. The same definition serves month or plan.

So I define it once in Unity Catalog and remove margin_pct, so that nobody can average it again.`,
 dq:'You set at_most_one_match: true on a join to make it faster. What are you promising, and who checks?',
 da:'You promise that each fact row matches at most one dimension row. It is not validated at runtime. If the join fans out, the measures are simply wrong. Test the uniqueness of the dimension key in the pipeline.',
 src:['uc-semantics/metric-views/query','uc-semantics/metric-views/basic-modeling']},

{id:'genie-wrong', day:5, h:'Genie gives a confident wrong number',
 q:`You attach 40 raw silver tables to a Genie Agent for finance. "What was December revenue?" returns a clean chart that is 12% too high, because it included test accounts. The CFO saw it.

What was the design error? What do you do before you let finance back in?`,
 r:[['D','Scope: a few curated gold tables or metric views for one subject, not 40 silver tables'],
    ['M','It writes SQL from the metadata and examples it has. Nothing told it that test accounts are excluded, so it could not know'],
    ['F','Put the rule in the data, for example a filter in the metric view, before relying on written instructions'],
    ['P','Benchmarks: questions with known answers from finance, run after every change. Overview asks for at least five, with 80% correct'],
    ['X','Permissions: data access follows each user\'s own Unity Catalog grants, so two people can get different totals for the same question']],
 a:`The mistake was to treat it as a search box over the lakehouse. Genie turns a question into SQL using the tables, descriptions and examples it was given. Test accounts look like any other customer, so the SQL was valid and the answer was wrong.

I rebuild it small: one subject, billing, with a revenue metric view and two or three dimensions. The exclusion of test accounts is a filter inside the metric view, so no question can bypass it. Instructions come second, because they guide but do not enforce.

Then I test it like software. Finance gives me twenty questions with approved answers. They become the benchmark, and I run it after each change.

And I tell users what it covers. A question outside its scope should be refused, not guessed.`,
 dq:'Two regional managers ask the same question and get different totals. Is that a bug?',
 da:'Probably not. Queries use the author\'s warehouse credentials for compute, but data access is checked against each end user. With row filters by region, each manager sees their own region. The answer should say so, or they will argue about the number.',
 src:['genie-agents/set-up']},

{id:'vault-when', day:5, h:'Vault or no vault?',
 q:`A client has three source systems and a team of four. Their consultant recommends a full Data Vault on Databricks. The CTO asks for your view.

When is it worth it, when is it not, and what would you do here?`,
 r:[['D','A clear position: not here by default. Medallion with SCD2 history and a star is enough for three sources and four people'],
    ['M','What a vault buys: sources load independently, history is never overwritten, and integration rules can change without reloading'],
    ['X','What it costs: many more tables and joins, and nobody can query it directly, so a star is needed on top anyway'],
    ['D','When you would change your mind: many overlapping sources, frequent new ones, strict audit needs, automated generation'],
    ['F','A middle way: keep raw history in bronze and model the vault only for the contested entity, such as customer']],
 a:`I would not do it here. A vault solves an integration problem: many systems describing the same things, changing often, with auditors asking what you knew and when. It lets each source load on its own and keeps every version.

The price is structure. One customer entity becomes a hub, several satellites and links, and any question needs many joins. You still build a star on top. With four people and three sources, most effort would go into plumbing.

What they need from it, full history and the ability to rebuild, they can get from an append-only bronze and SCD type 2 tables.

I would change my mind if they expect ten or more overlapping sources through acquisitions, or have a regulator who asks for lineage per attribute, and if they generate the code from metadata. Hand-written vaults fail.`,
 dq:'The load produces a new satellite row every night for every customer, though nothing changed. Where do you look?',
 da:'At the hash diff. It includes something that changes on each load, such as an extract timestamp, or it is sensitive to formatting: trailing spaces, null versus empty string, column order. Normalize the values, fix the order, exclude technical columns, and compare only with the latest row per key.',
 src:[], note:'Modeling judgment, not a Databricks docs fact.'},

{id:'pruning', day:6, h:'10 seconds became 4 minutes',
 q:`fact_usage is 6 TB, liquid clustered on event_date. This query was fast and is now slow after an "innocent" rewrite:

WHERE date_format(event_date, 'yyyy-MM') = '2026-12'

What do you look at in the query profile, what has happened, and what is the fix?`,
 r:[['P','In the scan: files read versus files pruned, and bytes read. Pruned has fallen to about zero'],
    ['M','Delta keeps min and max per file. A range on event_date is compared with them and skips files without opening them'],
    ['M','A function around the column hides it: min/max of event_date say nothing direct about the formatted string, so every file is read'],
    ['F','Filter the bare column: event_date >= \'2026-12-01\' AND event_date < \'2027-01-01\''],
    ['X','A bigger warehouse only hides it: the same 6 TB are read faster and at a higher price']],
 a:`I open the scan operator in the query profile and compare files pruned with files read. Before the rewrite almost everything was pruned. Now it reads the full table.

Clustering helps only through data skipping. For each file, the Delta log holds the minimum and maximum of a column. With a plain range the engine compares it with those values and never opens files outside December. With date_format around the column, the condition is about a computed string, and the statistics cannot answer it.

The fix is to leave the column bare and move the work to the constant.

The same thing happens in hidden ways: a cast because the types differ, or a filter through a view that wraps the column. And statistics exist only for the first 32 columns by default, so a filter on column 50 never prunes.`,
 dq:'Now the filter sits on a small dimension: JOIN dim_date d WHERE d.fiscal_period = \'P12\'. Can the fact still be pruned?',
 da:'Yes, by dynamic file pruning. The engine reads the dimension first, collects the matching keys, and uses them to skip fact files at runtime. By default the large table must be at least 10 GB with at least 10 files, and the fact must be laid out on the join key. Photon makes it broader and more reliable.',
 src:['optimizations/dynamic-file-pruning','tables/clustering']},

{id:'liquid-vs-partition', day:6, h:'More partitions, slower table',
 q:`usage_events is 900 GB, partitioned by event_date and customer_id, with 8,000 customers. Queries filter by customer, sometimes by date. It has 11 million files. The team proposes adding region as a third partition column.

What is wrong now, what do you propose, and how do you migrate?`,
 r:[['M','Each date and customer pair is its own directory, so files are tiny. Time goes into listing and opening, and OPTIMIZE cannot merge across partitions'],
    ['D','Another partition column multiplies the problem. Use liquid clustering on customer_id and event_date'],
    ['M','Clustering groups similar keys into well-sized files without fixed directories, so high cardinality and skewed customers are fine'],
    ['F','Clustering and partitioning cannot be combined, so convert or rebuild the table, then recluster existing data with OPTIMIZE FULL'],
    ['X','Changing the keys alone does not move old data, and up to four keys is a limit, not a target']],
 a:`Partitioning needs few values with a lot of data each. Here 8,000 customers times 365 days gives up to 3 million directories, on average well under a megabyte each. The engine spends its time on file handling. OPTIMIZE does not help, because it compacts only inside a partition.

Region would split those files again.

I would remove partitioning and cluster by customer_id and event_date. Liquid clustering sorts related rows into files of a sensible size. A huge customer spreads over many files, and small ones share. Queries prune by file statistics on either column, and the keys can change later.

To migrate, I build the clustered table next to the old one, compare counts and sums, and switch. I check afterwards with the query profile: files read should fall sharply.`,
 dq:'After ALTER TABLE ... CLUSTER BY, a normal OPTIMIZE runs nightly. A month later old data is still slow. Why?',
 da:'Normal OPTIMIZE applies the new keys to new data and does not rewrite what is already there. Run OPTIMIZE FULL once (DBR 16.0 and above). On a large table that can take hours, so schedule it.',
 src:['tables/clustering']},

{id:'spill-size', day:6, h:'Bigger or more?',
 q:`Two complaints about the same SQL warehouse. A: the month-end report takes 25 minutes, and its profile shows 300 GB spilled to disk. B: at 9 AM simple dashboards wait 40 seconds, but run in 2 seconds once they start.

Someone wants to double the warehouse size for both. Do you agree?`,
 r:[['D','A: size up. B: more clusters, or serverless scaling. Two different problems'],
    ['M','Spill means that a task\'s sort, join or aggregate does not fit in memory and goes through disk. A larger size gives more memory in total'],
    ['M','Waiting is a concurrency problem: queries queue for a free slot. Size does not fix the line, clusters do'],
    ['P','A: bytes spilled to disk in the profile. B: peak queued queries on the monitoring page, or waiting time in query history'],
    ['X','Before sizing up for A, check why so much data arrives: missing pruning, row explosion or skew will spill on any size']],
 a:`For A perhaps, for B no.

A is one heavy query that runs out of memory. Sorts and joins write to disk and read back, which is slow. A larger warehouse gives more memory, so the spill shrinks. But first I read the profile from the bottom up. If a join turns 1 billion rows into 9 billion, I fix the join, and the spill disappears for free.

B is a queue. The query needs 2 seconds and waits 40. Doubling the size makes it 1 second after the same wait. It needs more parallel capacity: a higher maximum number of clusters, or serverless, which adds clusters when waiting times grow.

I would also separate them. Month-end on its own warehouse stops one report from starving every dashboard, and shows who pays for what.`,
 dq:'You size up for A and spill falls to zero, but one task still takes 20 minutes. What is that?',
 da:'Skew. One key has most of the rows, so one task does most of the work and more machines sit idle. Compare max with median task time. Then look at AQE skew handling, salting, or treating the large key separately.',
 src:['compute/sql-warehouse/warehouse-behavior'], srcFix:{'compute/sql-warehouse/warehouse-behavior':'https://docs.databricks.com/gcp/en/compute/sql-warehouse/warehouse-behavior'}},

{id:'erasure', day:7, h:'Prove that customer 42 is gone',
 q:`A customer uses their right to erasure. Your engineer runs DELETE on bronze, silver and gold, shows COUNT(*) = 0, and closes the ticket. The auditor asks: "Is the data physically gone?"

Is it? Give the full procedure and the evidence.`,
 r:[['M','No. DELETE marks rows, often with a deletion vector, and the old Parquet files still hold the data. Time travel can read it'],
    ['F','REORG TABLE ... APPLY (PURGE) rewrites the files without those rows'],
    ['F','VACUUM after the retention period (7 days by default) removes the old files. Purge first, then wait, then vacuum'],
    ['X','Copies outside the table: Kafka, landing files, deep clones, exports, search indexes, materialized views'],
    ['P','Evidence: table history with the purge and vacuum, a failed time travel read, and a register of every copy']],
 a:`Not yet. DELETE changes what a query returns. With deletion vectors it only records that some rows are to be ignored; the Parquet file still contains them. And even after a rewrite, older versions keep the old files.

The procedure has four steps. DELETE by key in every layer, bronze first. REORG TABLE t APPLY (PURGE), which rewrites files that contain soft-deleted rows. Wait for the retention period, by default 7 days from the purge. Then VACUUM.

Then the copies. The landing file in S3 will bring the customer back at the next full refresh. Deep clones are independent tables. Kafka, exports and the search index need their own deletes.

As evidence I keep the history with the purge and vacuum timestamps. And I promise the customer a period that includes the wait, never "immediately".`,
 dq:'Could you design it so that you almost never need the purge?',
 da:'Crypto-shredding, or tokenization. Keep personal data in one small table and use a random token everywhere else, or encrypt each customer\'s fields with their own key. Erasure then means purging one small table or destroying one key. The cost is a join or a decryption on each read, and strict control of the mapping.',
 src:['tables/features/deletion-vectors','tables/operations/vacuum','ldp/gdpr']},

{id:'vacuum-short', day:7, h:'VACUUM to save money',
 q:`Storage is growing, so someone sets deletedFileRetentionDuration to 1 hour on all large tables, switches off the safety check and runs VACUUM. Costs fall. That night a long job fails with missing files, and the next day nobody can undo a bad MERGE.

Explain both failures. What would you have done about storage?`,
 r:[['M','VACUUM deletes files that the current version no longer references and that are older than the retention'],
    ['X','A long reader holds an older snapshot whose files were deleted under it. A long writer has files that are not committed yet and can lose them'],
    ['X','Time travel and RESTORE need the old data files, so the undo window is now 1 hour'],
    ['F','Keep at least 7 days. Shorten only for a table you can rebuild, and longer than its longest job'],
    ['P','Look at what is growing first: rewrite-heavy MERGEs, failed writes, tables without maintenance, external tables']],
 a:`Delta never changes a file in place. Every MERGE writes new files and leaves the old ones for older versions. VACUUM deletes those once they pass the retention age.

The job read a snapshot from the start of its run. During the run, files of that snapshot became old and were deleted after one hour, so it failed. The safety check that was switched off exists for this case.

The bad MERGE cannot be undone, because RESTORE needs the old files. History may still list the version, but the data is gone.

For storage, I find the cause. Often a MERGE rewrites half a table each hour, and clustering plus deletion vectors reduce that. Or tables are external and predictive optimization never runs on them. Moving them to managed tables brings OPTIMIZE and VACUUM automatically, with safe retention.`,
 dq:'So is a longer retention your backup?',
 da:'No. The docs say not to use table history as a long-term backup. It lives in the same place, under the same permissions, and it goes away with the table when a dropped table is cleaned up. For backup use a deep clone in another catalog and location, or another region. It is an independent copy, but it does not carry the source\'s history.',
 src:['tables/operations/vacuum','tables/history','tables/operations/clone','optimizations/predictive-optimization']},

{id:'predopt', day:7, h:'Who maintains 3,000 tables?',
 q:`You inherit 3,000 Delta tables. 60% are external. There is a nightly notebook that loops over all of them with OPTIMIZE and VACUUM. It takes 9 hours and fails halfway once a week.

What do you replace it with, and which tables will it not cover?`,
 r:[['D','Predictive optimization on Unity Catalog managed tables, and delete the notebook'],
    ['M','It decides per table whether OPTIMIZE, VACUUM or ANALYZE is worth it, and runs them on serverless compute'],
    ['X','It does not cover external tables, so 60% get nothing until they are converted to managed'],
    ['X','It ignores ZORDER: those tables should move to liquid clustering first'],
    ['P','Watch system.storage.predictive_optimization_operations_history for what ran and what it cost']],
 a:`The loop treats every table the same. Most need nothing on a given night, and the few that matter wait in the same queue.

For managed tables I switch on predictive optimization at the catalog level and let child objects inherit it. It looks at how each table is written and queried, and runs OPTIMIZE, VACUUM and ANALYZE only when useful. It is billed as serverless jobs, so I check its operations history table and compare it with the nine-hour job.

It does not run on external tables. So the real project is moving the 60% to managed, starting with those that are largest and most queried. Some stay external because other engines write to them. For those I keep a small job with an explicit list.

Tables with ZORDER move to liquid clustering, since predictive optimization does not run ZORDER.`,
 dq:'A managed table has had no writes for months, and it is never vacuumed. Why?',
 da:'A table needs a commit from Databricks compute before it is evaluated. For a table with no new commits, run VACUUM once by hand to start maintenance.',
 src:['optimizations/predictive-optimization','tables/clustering']},

{id:'abac-scale', day:8, h:'Mask e-mail in 400 tables',
 q:`Legal requires that only the privacy team sees customer e-mail. It appears in about 400 tables, and new ones appear weekly. The current plan is a script that adds a column mask to each table.

Design it better. What happens when two rules apply to the same column?`,
 r:[['D','ABAC: one policy at catalog level that masks columns with a governed tag, for example pii = email'],
    ['M','The policy matches on tags at query time and calls a mask UDF. New tables are covered as soon as the column is tagged'],
    ['X','Column tags do not inherit from the table, so an untagged column is unprotected. Tagging is the real control'],
    ['X','If two different masks resolve for one user and column, the query is blocked with an error. A manual mask plus a policy also conflicts'],
    ['P','Prove it: list columns that look like e-mail but have no tag, and test as a user outside the privacy team']],
 a:`The script is always one table behind. I turn it round: describe the data once and let one policy follow the description.

I define a governed tag, pii, with fixed values, and control who may assign it. Then one column mask policy on the catalog: for columns tagged pii = email, apply this mask function to all users except the privacy group. A new table is protected as soon as its column carries the tag.

So the weak point moves to tagging. Tables inherit tags from schema and catalog, but columns do not inherit. I scan for e-mail-like columns without a tag, and fail the deployment of a table that has them.

If two different masks apply to the same person and column, Databricks blocks the query. That is safe but looks like an outage. So I keep few policies, high up, with groups that do not overlap.`,
 dq:'After rollout, one old job cluster fails on every tagged table. Why, and what do you do?',
 da:'Compute below DBR 16.4 cannot read tables with ABAC policies, so access is denied instead of returning unmasked data. Upgrade the job. As a short bridge you can put its service principal in EXCEPT, but then it sees everything unmasked, so set an end date.',
 src:['data-governance/unity-catalog/abac/requirements','data-governance/unity-catalog/abac/policy-evaluation','data-governance/unity-catalog/abac/core-concepts']},

{id:'pipeline-identity', day:8, h:'The mask that became permanent',
 q:`You put a mask policy on silver. The next morning the gold materialized view holds "***" instead of e-mails, for everyone, the privacy team included. An engineer adds the pipeline's service principal to EXCEPT. E-mails are back, and now every analyst can read them in gold.

Explain both results. What is the right design?`,
 r:[['M','A refresh runs as the pipeline owner or run-as identity, and policies are evaluated for that identity'],
    ['X','Under the policy, the pipeline read masked values and stored them. The stored data is masked for everyone'],
    ['X','Exempted, it stores clear values in a new table that has no protection of its own'],
    ['F','Exempt the service principal and put the policy on gold as well: attach at the catalog and tag the gold columns'],
    ['D','Better still, do not carry e-mail into gold unless a use case needs it']],
 a:`Policies are evaluated for whoever runs the query. For a materialized view that is not the analyst but the pipeline's identity at refresh time.

In the first case that identity was subject to the mask. It read "***" and wrote "***". The privacy team is exempt from the policy, but there is nothing left to show them.

In the second case the identity was exempt, read clear text and wrote it to gold. Gold is another table. The policy on silver does not travel with the data.

The right design has both parts. The pipeline's service principal is in EXCEPT, because it must process real values, and no person may use that identity. The policy is attached at the catalog so that it covers gold too, and the gold column has its own tag.

And first of all I ask whether gold needs the e-mail. A customer key is usually enough.`,
 dq:'How would you detect that a tag was lost between silver and gold?',
 da:'Use lineage. For each tagged column in silver, look up its downstream columns in system.access.column_lineage and report those without the same tag. Run it after each deployment. Lineage has gaps, for example column lineage through UDFs, so combine it with a pattern scan of the data.',
 src:['data-governance/unity-catalog/abac/requirements','data-governance/unity-catalog/abac/policy-evaluation','data-governance/unity-catalog/data-lineage']},

{id:'audit-question', day:8, h:'Who read this table?',
 q:`An auditor asks: "Who read customer_pii last quarter, and where did that data go?" You have a day to answer.

Which sources do you use, what does each one answer, and what can you not prove?`,
 r:[['D','Audit log for who did what: system.access.audit. Lineage for where data went: system.access.table_lineage and column_lineage'],
    ['M','Both keep 395 days by default, so last quarter is covered. Audit events for a workspace are regional'],
    ['P','Start with lineage to find direct and downstream tables, then list readers of each, separating people from service principals'],
    ['X','Lineage gaps: RDDs, tables used inside a UDF body, renamed objects. Direct access to files in S3 is not visible there'],
    ['X','Honest limit: after a CSV download or a BI extract you know who took it, not where it went next']],
 a:`Two questions, two sources.

Who read it is in system.access.audit. I filter on the table and the quarter, and group by identity. Service principals are listed separately, because behind a dashboard one principal can stand for 200 readers, and then I need the BI tool's own log.

Where it went is in the lineage tables. I follow customer_pii downstream and repeat the reader list for each table that still contains personal columns.

Both are kept for 395 days by default, and only admins can read them until access is granted. So I set up a view for this in advance, not on the day.

I state the limits. Lineage is lost when objects are renamed, and RDD code is not captured. Anyone with direct S3 access bypasses all of it, so I also show that no external path or bucket policy allows that. After an export the trail ends at the person.`,
 dq:'The table was renamed in November. What does your answer look like now?',
 da:'Lineage is not preserved across a rename, so the graph starts again under the new name. Query both names and join them with the rename event from the audit log. Then make renaming of regulated tables a controlled change.',
 src:['admin/system-tables/','data-governance/unity-catalog/data-lineage']},

{id:'platform-layout', day:9, h:'Lay out the platform',
 q:`An AI company with 60 engineers starts on Databricks on AWS. It has dev, staging and prod, a finance team with restricted data, and new EU customers whose data must stay in the EU.

Whiteboard it: regions, metastores, workspaces, catalogs, storage, identities. Name the one decision that is hardest to change later.`,
 r:[['D','One metastore per region, so US and EU are separate, with EU data and compute in an EU workspace'],
    ['D','Catalogs are the main isolation unit: by environment and domain, such as prod_billing or dev_billing. Finance gets its own'],
    ['M','Workspace-catalog bindings make prod catalogs unreachable from the dev workspace, whatever a grant says'],
    ['M','Managed storage per catalog, in separate buckets for restricted data. Service principals write to prod; groups own; people read'],
    ['X','Hardest to change: region and storage location, then catalog names. Lineage and access control do not cross metastores']],
 a:`I start with what cannot move. EU data must stay in the EU, so there are two regions, each with its own metastore: a region has only one, and all its workspaces share it.

Per region I use three workspaces: dev, staging, prod. Data is separated by catalog, by environment and domain: prod_billing, prod_product, dev_billing. Finance has its own catalog, with its own bucket and owner group.

Grants alone are not enough for prod, since one wrong grant opens it. I bind prod catalogs to the prod workspace, so they do not exist from dev.

Tables are managed, with storage at catalog level. Groups own objects, service principals run jobs and are the only writers in prod.

Hardest to change are region and storage, because changing them means moving data. Then catalog names, because every query contains them. I spend the workshop on those two and leave cluster policies for later.`,
 dq:'The CEO wants one global revenue dashboard. EU rows may not leave the EU. What do you build?',
 da:'Aggregate in the EU and share only the result. The EU workspace computes revenue per month and plan, with a minimum group size, and shares that table with the US metastore through OpenSharing (formerly Delta Sharing). Legal confirms that the aggregates are not personal data. Lineage stops at the boundary, so document it.',
 src:['data-governance/unity-catalog/best-practices','data-governance/unity-catalog/access-control/workspace-catalog-binding'], note:'"Formerly Delta Sharing" is inferred from how the docs now use the name OpenSharing.'},

{id:'cost-spike', day:9, h:'The bill went up 70%',
 q:`The Databricks bill rose 70% in one month. The CFO wants to know why by tomorrow, and "never again".

How do you find the cause in an hour? What do you put in place, and what will tags alone not solve?`,
 r:[['P','system.billing.usage: compare the two months by product and SKU, then by job, warehouse or user, and take the top differences'],
    ['M','Usage is in DBUs, so join to list prices for money. Cloud costs for classic compute are on the AWS bill, not there'],
    ['D','Separate more work from more waste: did volume grow, or did a retry loop, an idle cluster or a full refresh run?'],
    ['F','Attribution by default: tags enforced by compute policies, and serverless usage policies for serverless'],
    ['X','Tags explain, they do not stop. You need auto-stop, size limits, timeouts and budget alerts with a named owner']],
 a:`I query system.billing.usage and compare this month with last by SKU and product. That usually points to one area. Then I group by job or warehouse and sort by the change, not the total. The top five normally explain most of it.

Next I look for the reason. If data volume rose 70%, the bill is right and the talk is about unit cost. If a job started retrying every ten minutes or somebody ran a full refresh each night, it is waste.

I report in money, so I join to system.billing.list_prices on SKU and on the price validity dates. For classic compute I add the AWS side, because the virtual machines are billed there.

To keep it from happening again: compute policies that require a team tag and limit size, auto-stop everywhere, job timeouts, and usage policies for serverless. Budgets alert the team that spends, not only the platform team.

And I give the CFO a unit: cost per million events. That number should fall, even when the bill rises.`,
 dq:'30% of the spend has no tag. What do you do with it in the report?',
 da:'Show it as its own line, "unattributed", with a target and an owner. Do not spread it over the teams, since that hides the problem. Reduce it by identity: run-as user or job owner gives a likely team for most rows.',
 src:['admin/system-tables/','admin/usage/system-tables','admin/usage/'], note:'That virtual machines for classic compute are billed by AWS is general knowledge; the page read did not cover it.'},

{id:'search-design', day:9, h:'Search that respects permissions',
 q:`A legal AI product searches 40M document chunks. A user may only see matters they are assigned to. Assignments change daily. The team proposes: "Take the top 20 results, then remove what the user may not see."

What is wrong with that? Design it.`,
 r:[['X','Filtering after retrieval leaves too few or no results, and can leak through counts, snippets or the model\'s context'],
    ['D','Filter during retrieval: each chunk carries matter_id, and the query has a filter with the user\'s matters'],
    ['M','AI Search has no row or column level permissions. Source policies do not apply to an index. The application must enforce access with filters'],
    ['F','Enforce on the server: the user\'s identity comes from the login token, matters from an entitlement table. Never from the prompt or the client'],
    ['X','Revocation: put matter_id on chunks and look up assignments at query time, so removing a user works at once without a re-sync']],
 a:`If the best 20 chunks belong to other matters, the user gets an empty page, although good documents exist further down. And forbidden text has already reached my application, one bug away from the prompt.

So the filter must be part of the search. Every chunk carries matter_id. At query time my service takes the user from the verified token, reads their matters from the entitlement table, and passes them as a filter.

I have to build this myself. AI Search does not enforce row-level permissions, and Unity Catalog policies on the source do not carry over: the index holds all rows. So users never get access to the index. Only the service principal does.

I store the matter on the chunk, not the list of users. If someone leaves a matter, I change one row in the entitlement table and the next query respects it. With users on each chunk I would re-sync thousands of chunks and be wrong until it finished.

The model only sees chunks that passed the filter. An instruction such as "do not reveal" is not a control.`,
 dq:'A partner is assigned to 9,000 matters. What happens to your filter, and what do you do?',
 da:'A list with 9,000 values becomes slow or hits a limit. Give groups an identity: put a coarser attribute such as client_id or practice_group on the chunk and filter on that where access is granted at that level. For very sensitive clients use a separate index. The exact limit on filter size is something to test, not to quote.',
 src:['ai-search/ai-search','ai-search/query-ai-search','data-governance/unity-catalog/abac/requirements'], note:'No documented maximum filter length was found.'},

{id:'bundle-prod', day:10, h:'Deployed from a laptop',
 q:`Your colleague runs databricks bundle deploy from their laptop to fix production on Friday. On Monday the nightly job has not run since Friday, and its name is "[dev maria] nightly_billing".

What happened? How should deployment work, and as whom does the job run?`,
 r:[['M','It was deployed with a development-mode target: names get a dev prefix and all schedules are paused'],
    ['D','Only CI deploys to staging and prod, from main, after tests. People have no deploy rights there'],
    ['M','mode: production checks the git branch if one is set, requires pipelines not to be in development mode, and does not allow cluster overrides'],
    ['F','run_as a service principal, so jobs survive when a person leaves and permissions are explicit'],
    ['P','CI logs in with workload identity federation, so there is no stored secret, and each deployment records the commit']],
 a:`The bundle has a target with mode: development. That mode is made for personal copies: it adds a prefix with the user's name and pauses all schedules and triggers. So the fix was deployed, but as Maria's private copy, and it never ran by itself.

The real cause is that a laptop can deploy to production at all. In my design a pull request runs unit tests and bundle validate. Merging to main deploys to staging and runs an integration test on a small dataset. Production takes the same commit after approval.

The production target has mode: production, with git.branch set to main, so a deployment from another branch is refused. run_as is a service principal. With a person as owner, the job stops when their account is closed.

CI authenticates through workload identity federation. The pipeline proves who it is with a short-lived token, so there is no secret to leak.`,
 dq:'An emergency comes on Saturday and CI is down. What does your process allow?',
 da:'A documented break-glass path: a named group can take on the deploy role for a limited time, the action is audited, and the change must be merged to main on the next working day. Note that --force skips the git branch check, so it needs a rule. If you leave this path out, people will build a hidden one.',
 src:['dev-tools/bundles/deployment-modes','dev-tools/bundles/run-as','dev-tools/ci-cd/flows']},

{id:'rollback', day:10, h:'Roll back the bad release',
 q:`Release 41 had a bug in the credit calculation. It ran for six hours: silver was updated by MERGE, gold was rebuilt, and invoices were exported. You redeploy release 40 in five minutes.

What is still broken? Lay out the full recovery in order.`,
 r:[['D','Code rollback does not roll back data. Separate the two in your plan'],
    ['F','Order: stop the jobs and exports, redeploy 40, repair silver, rebuild gold, reconcile, then correct what left the platform'],
    ['M','RESTORE returns a table to the version before the release, but also removes good commits made since. Often better: recompute the affected slice'],
    ['X','RESTORE counts as a data change: streams reading that table can process the restored files again and create duplicates'],
    ['P','DESCRIBE HISTORY finds the last good version. Afterwards compare totals with that version']],
 a:`The code is right again, but six hours of wrong data are still there, and some of it has left the building.

First I stop the pipelines and the export, so it does not get worse. Then I deploy release 40.

For silver I look at the history and find the last version before release 41. If only this job writes to it, RESTORE to that version and process the six hours again. If others wrote in between, RESTORE would remove their work, so I recompute only the affected rows from bronze and MERGE them.

I check who streams from silver. RESTORE adds files back as new data, so a downstream stream may read them twice. That stream needs an idempotent sink or a new start.

Gold is rebuilt from silver. Then I reconcile totals with the last good version.

Invoices cannot be rolled back. Finance sends corrections, and I supply the list of affected customers.`,
 dq:'How do you make the next rollback boring?',
 da:'Make changes in two steps. First add the new column next to the old one and fill both (expand), compare them for some days, then switch readers, and remove the old one last (contract). Each step can be undone by redeploying. Before a risky release, take a shallow clone or note the table versions.',
 src:['tables/history','tables/operations/clone','dev-tools/ci-cd/flows']},

{id:'code-test', day:10, h:'Write it: a testable transform', code:1,
 q:`Live coding, 8 minutes. This logic sits in a notebook cell that reads from prod: keep the latest record per event_id by ingest_time, drop rows with null units, and add billed = units * price.

Rewrite it as a function that can be tested without Databricks, and write the one test you care about most.`,
 r:[['D','A pure function: DataFrame in, DataFrame out. Reading and writing happen outside'],
    ['M','ROW_NUMBER over event_id ordered by ingest_time DESC, then keep 1. dropDuplicates would keep an arbitrary row'],
    ['M','A tie-breaker in the ordering, so equal ingest times give the same result each run'],
    ['P','The test uses a few hand-made rows with a duplicate, a null and a tie, and checks exact output'],
    ['X','You thought about order: filter nulls before or after dedupe gives a different answer, and you said which one is right']],
 a:`from pyspark.sql import DataFrame, Window, functions as F

def price_events(df: DataFrame) -> DataFrame:
    w = Window.partitionBy("event_id").orderBy(
        F.col("ingest_time").desc(), F.col("source_file").desc())
    return (df
        .withColumn("rn", F.row_number().over(w))
        .filter("rn = 1").drop("rn")
        .filter("units IS NOT NULL")
        .withColumn("billed", F.col("units") * F.col("price")))

def test_latest_record_wins(spark):
    df = spark.createDataFrame(
        [("e1", 1, "a", 5, 2.0),
         ("e1", 2, "b", 7, 2.0),
         ("e2", 1, "a", None, 2.0)],
        "event_id string, ingest_time int, source_file string, "
        "units int, price double")
    out = price_events(df).collect()
    assert [(r.event_id, r.billed) for r in out] == [("e1", 14.0)]

Say this while writing: I dedupe first and filter second. If the latest version of an event has null units, the event is invalid. Filtering first would bring back an older version that has been replaced.`,
 dq:'The unit test passes and production still breaks. Name three things this test cannot see.',
 da:'The real schema and its changes, permissions of the job identity, and behaviour at scale such as skew. So add bundle validate, an integration run in staging as the service principal on a sample, and expectations on the live data. Money should be DECIMAL as well: the test uses double and would hide rounding errors.',
 src:['dev-tools/ci-cd/flows']},

{id:'search-build', day:11, h:'Build it: index and query', code:1,
 q:`From memory, on paper: the steps to build a permission-aware AI Search over a chunks table on Free Edition. Include table properties, what you sync, how you query, and the test that proves user B cannot see user A's matter.`,
 r:[['F','Source Delta table with primary key, text, matter_id, and row tracking (or change data feed) enabled'],
    ['D','Delta Sync index with managed embeddings, triggered sync. Sync only the columns you need; matter_id must be among them'],
    ['M','Only synced columns can be returned or used as filters. Without matter_id in the index, the filter cannot work'],
    ['F','A server-side function that looks up the matters, builds the filter, and refuses if the list is empty'],
    ['P','A negative test: a query that matches A\'s document best, run as B, returns none of A\'s chunks']],
 a:`1. Table chunks(chunk_id primary key, matter_id, doc_id, text), with delta.enableRowTracking = true.
2. A table entitlements(user_email, matter_id).
3. An AI Search endpoint and a Delta Sync index on chunks: primary key chunk_id, managed embeddings on text, triggered sync, columns chunk_id, matter_id, doc_id and text.
4. A function:

def search_for(user, question):
    matters = lookup_matters(user)      # from entitlements
    if not matters:
        return []                       # never search unfiltered
    return index.similarity_search(
        query_text=question,
        columns=["chunk_id", "doc_id", "text"],
        filters={"matter_id": matters},
        query_type="hybrid",
        num_results=10)

5. The test. Put a unique phrase into matter A. Search for exactly this phrase as B. Expect zero chunks from A. Remove A from their own matter, search again, expect zero without a sync.

The line that matters most is the empty check. An empty filter could mean "no filter", and then the person with no rights sees everything.

In the interview: "I built this in a sandbox."`,
 dq:'Why hybrid search for legal documents, and what does it cost?',
 da:'Lawyers search for exact strings such as clause numbers, case names and defined terms, where embeddings are weak. Hybrid runs vector and keyword search together and merges the ranks, by default with Reciprocal Rank Fusion. It costs somewhat more per query, and returns at most 200 results by default. A reranker can follow, with added latency.',
 src:['ai-search/create-ai-search','ai-search/query-ai-search','ai-search/ai-search'], note:'Free Edition limits for AI Search were not re-checked today. The code was not run.'},

{id:'search-empty', day:11, h:'No results for the new associate',
 q:`You move the index to a storage-optimized endpoint to save money. Most users are happy. A new associate with only two small matters gets empty results, although the documents exist and the filter is right.

Why does it hit exactly this user? What are your options?`,
 r:[['M','Storage-optimized endpoints overfetch candidates and then apply the filter to them'],
    ['X','With a very selective filter, none of the fetched candidates belong to those two matters, so the result is empty'],
    ['D','The fewer rights a user has, the worse it gets. Averages hide it'],
    ['F','Options: a standard endpoint for this workload, separate indexes per client or group, or a fallback when a filter is very selective'],
    ['P','Measure recall and the share of empty results by entitlement size, not only overall']],
 a:`On this endpoint type the search first collects more candidates than needed and then applies the filter. A partner with thousands of matters passes most of them. The associate's two matters are a few hundred chunks out of 40 million. If none of those is among the candidates, nothing remains.

So the system is correct and useless at the same time, for exactly the users with the fewest rights. It is also hard to notice, because "no results" looks like a normal answer.

First I would test the same queries on a standard endpoint. The storage-optimized one is built for volume and cost, and this workload is dominated by filters. If cost forbids it, I split: an index per large client, so that each filter covers a larger share.

As a safety net, when a user has few chunks I can read them directly from the Delta table by matter_id and rank only those. That is exact and cheap at this size.

And I add a metric: empty results by number of matters.`,
 dq:'Also after the move, new documents appear only once a day. Coincidence?',
 da:'No. Storage-optimized endpoints support only triggered sync, and each sync partly rebuilds the index. Continuous sync exists only on standard endpoints. So freshness now depends on how often you start a sync. Promise a time to users and monitor it.',
 src:['ai-search/query-ai-search','ai-search/create-ai-search'], note:'How standard endpoints apply filters internally is not stated on the page, so test before you claim that they fix it.'},

{id:'hm-gap', day:12, h:'"Have you run this in production?"',
 q:`Say it out loud, 90 seconds. The hiring manager asks: "You have a strong data background, but have you run RAG or agents in production?"

Answer honestly, without shrinking and without overselling.`,
 r:[['D','The first sentence is a direct answer: not in production; I built it in a sandbox'],
    ['P','Then something concrete you built, with one detail that only a builder knows, such as the empty-filter case'],
    ['M','A bridge: which production problems of AI systems are data problems you have solved for years: permissions, freshness, lineage, evaluation, cost'],
    ['X','You name what you would not yet trust yourself with alone, and how you would close that gap'],
    ['F','Under 90 seconds, no apology, and a question or offer at the end']],
 a:`"Not in production, no. I have built one in a sandbox: a permission-aware search over documents, on Databricks, with my own test data.

What I took from it is that the model was the easy part. The hard part was making sure that somebody with no access rights gets nothing, and not everything, because an empty filter can mean no filter. That is a data access problem, and I have worked on those for most of my career: permissions, late data, lineage, cost, and proving that a number is right.

What I have not done is run an agent under real user load, or build an evaluation programme with a customer's experts. I would want to do my first of those next to somebody who has.

Most teams I would meet here have the reverse gap: strong on models, new to the data platform. Is that what you see with your customers?"

Use your own facts. If one sentence is not true for you, replace it.`,
 dq:'They push: "Our customers are AI engineers. Why would they listen to you?"',
 da:'Do not defend your CV. Give one example of a question you would ask them: "When someone leaves a project, how long until your search stops showing them its documents?" Most teams do not know. Being useful in five minutes is a better answer than credentials.',
 src:[], note:'Coaching judgment. Adapt it to your own experience.'},

{id:'hm-discovery', day:12, h:'Why Databricks at all?',
 q:`Role play, 3 minutes, out loud. You meet the CTO of an AI-native startup: 25 people, Postgres, S3, a separate vector database, model APIs. "It works. Why would we need Databricks?"

What do you say first, and when would you tell them not to buy?`,
 r:[['D','You start with questions, not with a pitch: what hurts, what grows, what will be audited'],
    ['M','You link one pain to one mechanism, such as one permission model across tables and search, or usage data that feeds billing and evaluation'],
    ['X','You say when not to: small data, no compliance pressure, one team. Honesty earns the next meeting'],
    ['P','You propose a small proof with a success number and an end date'],
    ['F','You start next to Postgres and S3, not with a migration']],
 a:`"Perhaps you don't. Can I ask three things first?

When a customer asks how much they used last month, how do you compute it, and do they ever dispute it? When you change a prompt, how do you know the product got better? And has a customer's security team asked yet who can see what in your vector store?"

Then I pick the one that hurts. Say it is billing: "Usage events in S3, invoices from Postgres, and a script between them. I would put the events into one governed table, build billing on it, and reuse the same data for evaluation. Two weeks, one number: your invoice matches the raw events to within 0.1 percent. Postgres stays."

And I say when not to. "If you have 50 gigabytes, one team and no enterprise customers, stay with Postgres. Call me when your first large customer sends a security questionnaire."`,
 dq:'"Snowflake told us the same thing." What do you answer?',
 da:'Do not attack it. Say what Snowflake does well. Then ask what the work looks like: mostly SQL analytics, or also Python, streaming and model work on the same data? Offer to run the same proof on both with the same success number. Confidence in the test is stronger than a feature list.',
 src:[], note:'Coaching judgment. Check current product claims before the call.'},

{id:'hm-story', day:12, h:'A trade-off you got wrong',
 q:`Out loud, 2 minutes. "Tell me about an architecture decision you made that turned out to be wrong."

Use a real one from your own work. Structure: context, the options, why you chose it, how you noticed, what it cost, what you do now.`,
 r:[['D','A real decision that you owned, not the team\'s or the vendor\'s mistake'],
    ['M','The reasoning at that time was sensible, and you can say what you did not know'],
    ['P','How you noticed: a number, an incident, a cost'],
    ['X','What it cost, said plainly'],
    ['F','What you do differently now, with one later example where you did it']],
 a:`There is no model text for this one, because it has to be yours. Here is the shape with a made-up example:

"We had to choose how to load a large event table. (Context.) I chose a daily full rebuild over incremental, because it was simple and always correct. (Options and reason.) After a year the volume was six times higher, and the job ran into business hours. (How I noticed.) We spent three weeks converting it, under pressure. (Cost.) The choice was right on day one. My mistake was not writing down when it would stop being right. Now every design I sign has a line: this holds until X. On the next project that line made us switch two months early. (Now.)"

Write your own in six short lines on paper. Then say it twice without reading.`,
 dq:'They ask: "What would the people on that project say about you?"',
 da:'Give one strength and one real criticism, both with an example. "They would say I explain decisions well, and that I held on to the rebuild for a month too long." If the criticism is a hidden compliment, they will notice.',
 src:[], note:'The example in the answer is invented. Do not use it as your own.'},
/* Added Dec 24: focus areas. w:1 = asked first on its day. */
{id:'mon-silent', day:2, w:1, paper:1, h:'All green, dashboard three days old',
 q:`Pen and paper, 10 minutes. A CFO finds that the revenue dashboard stopped at Sunday. It is Wednesday. Every job shows green, and nobody got an alert.

List at least three ways this can happen. Then draw the layers of monitoring you would build, and say which layer catches each case.`,
 r:[['X','Causes that stay green: the schedule was paused, the source delivered nothing, a filter or join dropped the rows, the dashboard reads another table'],
    ['M','A failure alert needs a run that fails. It says nothing about a run that never started, or one that succeeded with zero rows'],
    ['D','Layers: run status, duration and lateness, freshness of the table, volume and quality of the data, then the business number'],
    ['P','The check that catches all cases sits at the end: the newest business date in the gold table, compared with now'],
    ['F','That check runs independently of the pipeline and has an owner and a deadline, such as "gold is complete by 07:00"']],
 a:`Green means that what ran did not fail. Three things hide behind it. The schedule was paused, so nothing ran. The source sent no files, so the job loaded zero rows and succeeded. Or a change upstream made a join drop the new rows.

I draw five layers. One, did it run and succeed: job notifications. Two, was it on time: duration warnings and a check for runs that did not happen. Three, is the table fresh: the time of the last commit, and better, the newest event date inside it. Four, does the data look normal: row counts, nulls, quarantine rate. Five, does the business number reconcile with the source.

The most useful alert is closest to the user: max(usage_date) in gold is older than yesterday at 07:00. It catches every cause, also the ones I did not think of. The lower layers then tell me where it broke.

And it must not be a task in the same job. If the job does not run, neither does its check.`,
 dq:'The table was committed to an hour ago, and freshness monitoring says OK. The data is still from Sunday. How?',
 da:'Commit freshness and event freshness are different things. An OPTIMIZE, an empty MERGE or a reload of old data can all create commits. The Databricks anomaly detection freshness check is based on commit history, and event freshness is not supported in the current version, so check the newest event time yourself.',
 src:['data-governance/unity-catalog/data-quality-monitoring/anomaly-detection','jobs/notifications'], note:'The layering is engineering judgment.'},

{id:'mon-eventlog', day:3, w:1, code:1, h:'Write it: who breaks our rules?',
 q:`Live coding, 6 minutes. You have 40 Lakeflow pipelines with expectations. Nobody looks at the pipeline pages.

Write a query that shows, per pipeline, table and rule, how many records failed in the last day and what share that is. Where does the data live, and how do you turn it into an alert?`,
 r:[['D','The pipeline event log, across pipelines: system.lakeflow.pipeline_events. The event_log() function covers one pipeline'],
    ['M','Expectation results are in events of type flow_progress, under details:flow_progress.data_quality.expectations'],
    ['M','That field is an array, so explode it, then sum passed_records and failed_records per rule'],
    ['F','Alert on the share against a baseline, not on "more than zero", and send it to the owner of the table'],
    ['X','Rules with ON VIOLATION FAIL UPDATE record no metrics, so they never appear here. You need the failure alert for them']],
 a:`SELECT pipeline_id, e.dataset, e.name AS rule,
       SUM(e.failed_records) AS failed,
       SUM(e.failed_records) / NULLIF(SUM(e.failed_records + e.passed_records), 0) AS failed_share
FROM (
  SELECT pipeline_id,
         explode(from_json(
           to_json(details:flow_progress.data_quality.expectations),
           'array<struct<name:string,dataset:string,passed_records:bigint,failed_records:bigint>>')) AS e
  FROM system.lakeflow.pipeline_events
  WHERE event_type = 'flow_progress'
    AND event_time >= current_timestamp() - INTERVAL 1 DAY)
GROUP BY ALL
HAVING failed > 0
ORDER BY failed_share DESC;

In an interview the path matters more than perfect syntax: flow_progress, data_quality, expectations, explode, sum.

I put this in a SQL alert each hour. The condition is on the share, compared with the same rule's last 30 days, because a rule that always fails 0.2% is noise and one that jumps to 5% is news.

The system table covers all pipelines in the region. The event_log() function works for one pipeline and can be called only by the owner.`,
 dq:'One rule has shown zero failures and zero passes since Monday. Good news?',
 da:'No. Zero passed means that no rows went through the rule: the flow stopped, received nothing, or the rule was renamed or removed. Alert on rules that existed last week and have no records today. A monitor must notice when its own input is missing.',
 src:['ldp/monitor-and-query-events','ldp/monitor-event-log-schema','admin/system-tables/pipeline-events','sql/language-manual/functions/event_log','ldp/expectations'], note:'The query was not run. The conversion of the VARIANT field is written from the documented column types.'},

{id:'mon-stream-lag', day:4, w:1, h:'The stream is healthy and falling behind',
 q:`A usage stream has been running for months without an error. Since a customer launch, the dashboard lags by 10 minutes, then 40, then 2 hours. The job status is "Running".

Which numbers do you read, in which order? How do you alert on this before anyone sees it?`,
 r:[['M','Compare inputRowsPerSecond with processedRowsPerSecond. If more arrives than is processed, delay grows without any error'],
    ['P','Backlog by source: Kafka maxOffsetsBehindLatest, Delta and Auto Loader numBytesOutstanding or numFilesOutstanding'],
    ['M','durationMs shows where a batch spends its time: addBatch is the work itself, latestOffset is listing the source, commit times point to state or storage'],
    ['F','Alert on backlog: the job notification for streaming backlog, using a 10-minute average. For more, a StreamingQueryListener that sends metrics out'],
    ['X','A failure alert never fires. And a rate limit such as maxFilesPerTrigger can cause the lag by itself, on idle compute']],
 a:`"Running" only says the process is alive. I look at three things from the query progress.

First, rates. If 50,000 rows arrive per second and 40,000 are processed, the backlog grows by 10,000 every second. That explains a delay that keeps getting longer.

Second, the backlog itself: offsets behind for Kafka, outstanding bytes or files for Delta and Auto Loader. This is the number to alert on, because it is what the user feels.

Third, durationMs, to find the reason. If addBatch dominates, the work is too heavy: skew, spill, a slow MERGE. If state commit times grow, it is state size.

Then the fix follows: more compute, a cheaper sink, or raising a rate limit when the cluster is idle.

For alerting, Lakeflow Jobs has a streaming backlog notification, based on a 10-minute average. The threshold comes from the promise to the user: if 15 minutes of delay is acceptable, I alert at about 10.`,
 dq:'The stream is a pipeline task inside a job. You configure the backlog notification and never get one. Why?',
 da:'Streaming backlog notifications are not supported for pipeline tasks. For a Lakeflow pipeline, read backlog_bytes from the flow_progress events in the event log and put a SQL alert on it. Test an alert once by forcing it, or you do not know that it works.',
 src:['structured-streaming/stream-monitoring','jobs/notifications','ldp/monitor-and-query-events']},

{id:'mod-pk', day:5, w:1, h:'The primary key that lied',
 q:`You declare PRIMARY KEY (customer_id) RELY on dim_customer. A load bug inserts 300 customers twice. No error appears. The next day two reports that both count customers give different numbers.

Why was the insert allowed? What did RELY do? How do you model keys safely on Databricks?`,
 r:[['M','Primary and foreign keys are informational. Only NOT NULL and CHECK are enforced on write'],
    ['M','RELY tells the optimizer to trust the key, so it may drop a DISTINCT or remove a left join it believes cannot change the result'],
    ['X','With duplicates present, a query can be wrong depending on how it was rewritten, so two reports disagree'],
    ['F','Enforce uniqueness in the load: MERGE on the key with a deduplicated source, plus a test on COUNT(*) versus COUNT(DISTINCT key)'],
    ['D','Declare keys for documentation and tools, and add RELY only where the pipeline proves the key on every load']],
 a:`Coming from Oracle or SQL Server, people expect the database to refuse the row. Databricks does not. Primary, foreign and unique keys describe the model but reject nothing. NOT NULL and CHECK are enforced, and a violation fails the transaction.

RELY goes a step further. It is my promise that the key holds, and the optimizer uses it. SELECT COUNT(DISTINCT customer_id) may be planned without the DISTINCT, since a key is unique by definition. With 300 duplicates, that report is now wrong, while another query written differently is right.

So the order matters. First the pipeline guarantees uniqueness: a MERGE on customer_id from a deduplicated source, and a check after the load that fails the run. Only then do I add RELY.

I still declare keys everywhere. They tell BI tools and people how tables join.`,
 dq:'Which useful speed-up do you get from RELY in a star schema, when it is true?',
 da:'Join elimination. A view joins the fact to eight dimensions with left joins. A report uses columns from two. For the other six the optimizer knows that each fact row matches at most one dimension row, so it removes those joins. It needs a pro or serverless warehouse, or serverless compute.',
 src:['tables/constraints','sql/user/queries/query-optimization-constraints']},

{id:'mod-late-dim', day:5, w:1, h:'The fact arrived before the customer',
 q:`Usage events for customer 881 arrive at 09:00. The CRM sends customer 881 at 18:00, and the plan history says the plan started last week. Your fact load looks up a surrogate key in dim_customer (SCD type 2) at 09:05.

What goes wrong? Compare at least two designs, and say how the row gets corrected later.`,
 r:[['X','The lookup finds nothing: an inner join loses the event, and a null key breaks reports'],
    ['F','Option: insert a placeholder dimension row for 881 at once, use its key, and fill in the attributes when the CRM record arrives'],
    ['F','Option: load to an "unknown" member, keep the business key on the fact, and re-key those rows later'],
    ['M','With SCD2, a backdated change creates or splits a version. Facts that already point to the old version now have the wrong key'],
    ['D','A choice with a reason: store the business key plus event time on the fact and resolve the version at read or in gold, so that late history needs no rewrite']],
 a:`At 09:05 there is no row for 881. An inner join silently drops the usage. A left join gives a null key, and the usage disappears from every report grouped by customer.

The classic answer is a placeholder: create 881 in the dimension with "name unknown", take its key, and let the CRM load update that row in the evening. Facts do not change. This works well for new customers.

The harder part is backdating. The plan started last week, so the version valid at the event time is inserted after the fact was loaded. A surrogate key stored on the fact points to the wrong version. I would need to find and re-key the affected facts.

On Databricks I often avoid this. The fact keeps customer_id and event_time. Silver holds the SCD2 history, and gold resolves the version with a date-range join and is recomputed for recent days. Late history is then corrected by the next run. The price is a heavier join, so finished months are frozen.`,
 dq:'Finance has closed November. A backdated price for November arrives in December. What does your model do?',
 da:'It must not change November silently. Keep two times: when the price was valid and when you learned about it. November as reported uses only what was known at closing. The difference is posted as an adjustment in December, with a reference to November. This is a business rule first, so agree it with finance.',
 src:['ldp/cdc'], note:'Dimensional modeling practice, not a Databricks docs fact.'},

{id:'mod-obt', day:5, h:'One big table for everything?',
 q:`An analytics lead wants one wide gold table: usage, customer, plan, invoice and support tickets, 340 columns, "because joins are slow on Databricks". The data team wants a third normal form model, "because it is clean".

Who is right? Propose the model and defend it to both.`,
 r:[['D','Neither. Star schemas in gold: facts at a clear grain with shared dimensions. Wide tables only as a derived product for one use'],
    ['M','3NF costs many joins per query, and a filter on a field in another table can force a full scan of the big one. Databricks advises against heavy normalization'],
    ['X','One wide table mixes grains: tickets and invoices repeat per usage row, so sums are wrong'],
    ['X','A change in one customer attribute rewrites a huge number of rows, and every team depends on one table'],
    ['P','Decide with evidence: take the ten most important queries and measure files read and time on both designs']],
 a:`Each is right about the other's problem.

3NF is built to avoid update anomalies in transaction systems. For analytics it means many joins, and when the filter is on another table, less data can be skipped. Databricks recommends against heavily normalized models for the lakehouse.

The single wide table has the opposite issue. Usage, invoices and tickets have different grains. In one row they repeat each other, and somebody will sum an invoice amount 5,000 times. When a customer changes region, millions of rows are rewritten.

I propose stars: fact_usage, fact_invoice and fact_ticket, with shared customer, plan and date dimensions. Dimensions are wide and denormalized, so most queries need two or three joins to small tables, which are broadcast and fast.

If one dashboard needs a flat table, I build it from the star as a materialized view, for that grain only. It can be thrown away and rebuilt.`,
 dq:'"But then an event that updates two tables can be seen half done." Is that a real concern?',
 da:'Yes. By default a transaction covers one table, so a reader can see the fact before the dimension. Options: load dimensions first, publish gold in one final step, let queries tolerate missing dimension rows, or use tables with catalog commits enabled, which support transactions over several tables. Check their current status first.',
 src:['transform/data-modeling']},

{id:'mon-spark-ui', day:6, w:1, h:'Two hours, and the workers are asleep',
 q:`A nightly job takes 2 hours. In the Spark UI timeline you see short jobs of 1 to 2 minutes, with gaps of 10 minutes between them. Then one stage at the end runs for 35 minutes, and its slowest task takes 33 minutes while the median is 40 seconds.

Read this picture aloud. What are the two problems, and what would you check for each?`,
 r:[['M','Gaps mean that no Spark work is running: the driver is busy or waiting, and the workers are idle but paid for'],
    ['P','For the gaps: look for Python loops, pandas or API calls on the driver, very long query plans, and check driver load in the metrics'],
    ['M','The long stage is skew: one task has far more data. Compare max with median in the task summary, for duration and shuffle read'],
    ['F','Gaps: move the logic into Spark, or run independent steps in parallel. Skew: AQE, a broadcast join, salting, or treat the hot key separately'],
    ['X','More workers help neither. The gaps are on the driver, and one task cannot be split over machines']],
 a:`I read the timeline from left to right. The gaps are the bigger problem. During a gap no Spark job runs, so the workers wait and I pay for them. The time goes to the driver. Typical reasons are a Python loop that calls an API or collects data, or hundreds of withColumn calls that make the plan very slow to build. I match the gap times with the cells or tasks and look at driver load.

The last stage is different. Median 40 seconds, maximum 33 minutes: one task has nearly all the data. I open the stage and compare shuffle read size per task. If the largest is fifty times the median, it is skew on a join or group key.

Doubling the cluster would double the cost and change nothing. For the gaps I turn the loop into a set-based operation. For the stage I find the hot key, often null or a default value, and filter or handle it separately.`,
 dq:'Same picture, but in the long stage all tasks take about the same time, and spill is high. What changes?',
 da:'It is not skew but too much data per task for the memory available. Look at how the data got so large: row explosion or missing pruning. Then use more, smaller partitions, or workers with more memory per core. If input is high and spill is zero, it is an I/O problem: read less through pruning and column selection.',
 src:['optimizations/spark-ui-guide/spark-job-gaps','optimizations/spark-ui-guide/long-spark-stage','optimizations/spark-ui-guide/']},

{id:'cost-mode', day:6, w:1, h:'Cut the job bill by 40%',
 q:`90 nightly jobs run on two all-purpose clusters that never switch off. One stream runs all day to feed a report that is read at 8 AM. Someone moved ten jobs to serverless, and those became faster but not cheaper.

Where is the money, and in what order do you change things?`,
 r:[['D','Order: idle and wrong compute type first, schedule second, query tuning last'],
    ['M','Scheduled jobs on all-purpose compute pay a higher rate, and an always-on cluster also bills for idle time'],
    ['F','Replace the all-day stream by the same code with the AvailableNow trigger before 8 AM. It keeps the checkpoint and exactly-once processing'],
    ['M','Serverless has two modes. Performance-optimized is the default and starts in under a minute; standard takes 4 to 6 minutes and uses fewer DBUs'],
    ['X','Something can get worse: sharing one job cluster creates contention, and spot workers can be lost in a long job. Measure per job, before and after']],
 a:`I follow the hours, not the queries. Two clusters that never sleep bill 48 hours a day for perhaps six hours of work, at the all-purpose rate. Moving the jobs to job compute or serverless removes the idle time and gets the lower rate. That is the largest step and needs no change in logic.

Second, the stream. Nobody reads the report before eight. I keep the streaming code and run it with AvailableNow at six. It processes everything new, then stops. The checkpoint works as before.

Third, the serverless jobs. They run in performance-optimized mode, the default, which keeps start-up short and uses more DBUs. Nightly batch does not need that. Standard mode starts a few minutes later and costs less.

Then I tune the five most expensive jobs, since the rest will not matter.

I compare cost per job before and after from system.billing.usage, and check that all jobs still finish before eight.`,
 dq:'One job has nine tasks that can wait and one that cannot. Can you give them different performance modes?',
 da:'No. The mode is set per job, not per task. Split it into two jobs and have one trigger the other. It is a good example of how a cost decision shapes the job design.',
 src:['compute/serverless/performance-modes','lakehouse-architecture/cost-optimization/best-practices','admin/system-tables/jobs-cost']},

{id:'perf-mv', day:6, h:'The materialized view that recomputes everything',
 q:`Forty dashboard tiles aggregate the same 4 TB fact. You add a materialized view with daily revenue per customer. Dashboards are fast, but each hourly refresh costs as much as a full rebuild. The definition uses SUM(amount), where amount is a DOUBLE, and it runs on classic pipeline compute.

Why is it not incremental? How do you find out for sure, and what do you change?`,
 r:[['M','Incremental refresh needs serverless compute. On classic compute every refresh is a full recompute'],
    ['M','SUM over FLOAT or DOUBLE is not eligible either. Cast to DECIMAL, which is right for money anyway'],
    ['P','The event log, event type planning_information, names the technique used, such as ROW_BASED or COMPLETE_RECOMPUTE. EXPLAIN CREATE MATERIALIZED VIEW checks it in advance'],
    ['F','Turn on row tracking and deletion vectors on the source tables, as some operations need them'],
    ['X','Even when eligible, a cost model decides at each refresh. A large change set, such as a big backfill, leads to a full recompute']],
 a:`Two reasons, and either is enough. Incremental refresh works only on serverless compute. And adding floating point numbers depends on the order, so the engine cannot safely add only the difference. That rules out SUM on DOUBLE.

I do not guess. The pipeline event log has planning_information events that say which technique was used and why others were rejected. Before I create a view I run EXPLAIN CREATE MATERIALIZED VIEW.

I change amount to DECIMAL, which money should be in any case. I move the pipeline to serverless and enable row tracking on the fact.

Then I look at the refresh rate. If data arrives twice a day, an hourly refresh is waste, however incremental it is.

And I accept the exceptions. After a backfill that touches half the table, a full recompute is the cheaper choice, and the cost model takes it.`,
 dq:'A rule says that this view must never do an expensive full recompute without someone knowing. What do you use?',
 da:'A refresh policy. AUTO lets the cost model choose. INCREMENTAL prefers incremental but can fall back. INCREMENTAL STRICT fails and does not fall back, so you get a failure alert and decide. The price is that the data stays old until somebody acts.',
 src:['ldp/incremental-refresh']},

{id:'mon-query-history', day:7, w:1, code:1, h:'Write it: why was Monday slow?',
 q:`Live coding, 6 minutes. Users say "the warehouse was slow on Monday". You were on holiday, so the live monitoring page does not help.

Write a query on system.query.history that shows, per hour, whether queries were waiting, or slow while running, and whether they spilled or read too much. How do you read the result?`,
 r:[['D','Split the total time: waiting_at_capacity (queue), waiting_for_compute (start-up), compilation, execution'],
    ['M','High waiting at capacity is concurrency, so add clusters. High waiting for compute is a cold start. High execution is the query or its size'],
    ['P','Percentiles per hour and warehouse, not averages, together with spilled_local_bytes and pruned_files versus read_files'],
    ['F','From the hour to the query: list the top statements by execution time and compare with the same statements the week before'],
    ['X','Limits: classic notebook and job clusters are not listed, rows can take up to an hour, and access is restricted by default']],
 a:`SELECT date_trunc('HOUR', start_time) AS hour,
       COUNT(*) AS queries,
       percentile_approx(waiting_at_capacity_duration_ms, 0.95) / 1000 AS p95_queue_s,
       percentile_approx(waiting_for_compute_duration_ms, 0.95) / 1000 AS p95_startup_s,
       percentile_approx(execution_duration_ms, 0.95) / 1000 AS p95_exec_s,
       SUM(spilled_local_bytes) / 1e9 AS spill_gb,
       SUM(pruned_files) / NULLIF(SUM(pruned_files + read_files), 0) AS pruned_share
FROM system.query.history
WHERE start_time >= '2026-12-21' AND start_time < '2026-12-22'
  AND compute.warehouse_id = :warehouse_id
GROUP BY ALL
ORDER BY hour;

Then I read it by column. If queue time jumps at nine and execution stays flat, too many people came at once: allow more clusters. If start-up time is high in the first hour only, it was a cold warehouse. If execution rises with spill, the warehouse is too small or a query changed. If the pruned share falls, somebody lost the filter on the clustering key.

I always compare with the Monday before. "Slow" needs a baseline.`,
 dq:'All numbers are normal, but the users insist. Where else can the time go?',
 da:'Outside execution. result_fetch_duration_ms shows slow transfer of large results to the client. After that it is the BI tool: one dashboard page may send 30 queries one after another. Count the queries per user and minute, and check from_result_cache to see whether Monday lost the cache.',
 src:['admin/system-tables/query-history','compute/sql-warehouse/warehouse-behavior'], srcFix:{'compute/sql-warehouse/warehouse-behavior':'https://docs.databricks.com/gcp/en/compute/sql-warehouse/warehouse-behavior'}, note:'The query was not run. compute.warehouse_id is from memory; the other columns are on the docs page.'},

{id:'mon-dq-choice', day:7, w:1, h:'Three kinds of data monitoring',
 q:`Three incidents last month. A: a table was not updated for a day. B: a billing row had a negative price. C: over six weeks the share of "unknown" region rose slowly from 1% to 18%.

You have expectations, anomaly detection and data profiling. Which one catches which incident, and why do the other two miss it?`,
 r:[['D','A: anomaly detection. B: expectations. C: data profiling with drift metrics'],
    ['M','Anomaly detection learns from commit history and row counts per table, and covers a whole schema without rules'],
    ['M','Expectations check each row against a rule you wrote, while the data is being loaded. They only know what you thought of'],
    ['M','Profiling computes statistics per time window and compares them with earlier windows or a baseline table'],
    ['X','Slow drift looks normal from day to day, so C needs a fixed baseline, not only a comparison with yesterday']],
 a:`Each looks at something different.

Anomaly detection is wide and shallow. I switch it on for a schema, and it learns how often each table is committed to and how many rows arrive. Incident A is exactly its case. It would not see one negative price among millions of rows.

Expectations are narrow and exact. price >= 0 catches B in the row where it happens, before it reaches the invoice. But they run inside the pipeline, so if the pipeline does not run, there is no result. And nobody wrote a rule for "unknown is increasing".

Profiling is deep on a few tables. A time series profile stores statistics per window, and the drift table compares them. For C, day-to-day changes are tiny, so I set a baseline table with an accepted distribution, and slice by country.

So: anomaly detection on all of gold and silver, expectations on every rule that protects money, and profiling on perhaps ten tables that matter most. Then alerts on the results, or it is only a nice dashboard.`,
 dq:'Anomaly detection reports nothing for a table, although Black Friday tripled its volume, then half the rows went missing the week after. Why could it miss that?',
 da:'Completeness checks whether the last 24 hours fall below a predicted range, and the range is learned from history. After an unusual peak the range can be wide, and too many rows is not what it checks for. For known seasonal tables, add your own check, such as this week against the same week last year.',
 src:['data-governance/unity-catalog/data-quality-monitoring/anomaly-detection','data-governance/unity-catalog/data-quality-monitoring/data-profiling/','ldp/expectations'], note:'That a peak widens the learned range is my inference, not a docs statement.'},

{id:'code-merge', day:7, w:1, code:1, h:'Write it: a MERGE you can run twice',
 q:`Live coding, 8 minutes. updates(event_id, customer_id, units, updated_at, op) arrives in batches. It can hold several versions of one event, versions older than what the target has, and op = 'D' for deletes.

Write one MERGE into fact_usage that is correct when run twice, and when batches come in the wrong order. Say what it still cannot handle.`,
 r:[['F','Deduplicate the source first: ROW_NUMBER per event_id by updated_at DESC, keep 1'],
    ['M','Without it, several source rows match one target row, and MERGE fails, or inserts duplicates when the event is new'],
    ['M','Guard every matched branch with s.updated_at > t.updated_at, so older versions and reruns change nothing'],
    ['D','Handle deletes as a matched branch, and do not insert rows with op = \'D\''],
    ['X','After a hard delete the target forgets the event, so an older update arriving later inserts it again. Keep a soft-delete flag or use AUTO CDC']],
 a:`MERGE INTO fact_usage t
USING (
  SELECT * FROM updates
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY event_id ORDER BY updated_at DESC) = 1
) s
ON t.event_id = s.event_id
WHEN MATCHED AND s.updated_at > t.updated_at THEN UPDATE SET
  t.customer_id = s.customer_id,
  t.units = s.units,
  t.updated_at = s.updated_at,
  t.is_deleted = (s.op = 'D')
WHEN NOT MATCHED THEN INSERT
  (event_id, customer_id, units, updated_at, is_deleted)
  VALUES (s.event_id, s.customer_id, s.units, s.updated_at, s.op = 'D');

Three points to say aloud. The source is reduced to one row per key, otherwise the result is an error or a duplicate. The condition on updated_at makes it safe to run twice, and safe for late batches. And I use a soft delete: the row stays with is_deleted = true, so an old update cannot bring the event back. Even a delete for an unknown event is stored, for the same reason.

What it cannot handle: two versions with the same updated_at. I need a second ordering column from the source.

Readers use a view that filters is_deleted.`,
 dq:'The target has 5 TB and each batch has 10,000 rows. The MERGE reads almost the whole table. What do you do?',
 da:'Help it to skip files. Cluster the target on a column in the merge condition. If event_id is random, add the event date to the condition, so that files outside the batch\'s date range are pruned. That is only correct if an event never changes its date. Deletion vectors reduce the rewriting part.',
 src:['sql/language-manual/delta-merge-into','ldp/cdc','tables/clustering'], note:'The code was not run. The docs confirm the error for several matches; that unmatched duplicates are inserted is general Delta knowledge.'},

{id:'mon-sql-alert', day:9, w:1, h:'The alert that slept through the outage',
 q:`You built a SQL alert: "notify if the count of failed payments in the last hour is above 100". On Friday the payment loader was down for 5 hours. The alert stayed OK. In another week it fired 60 times in one night, and the team muted it.

Explain both failures and redesign the alert.`,
 r:[['M','The alert only judges the query result. No data means a count of 0 or no rows, which is below 100, so it says OK'],
    ['F','Choose what an empty result means in the alert settings, and add a separate freshness check on the same table'],
    ['M','Notifications can repeat until the alert returns to OK. A value that moves around the threshold fires again and again'],
    ['F','Less noise: a rate and not a count, over a longer window, one notification per incident, and a notice when it is OK again'],
    ['D','Every alert has an owner and a first action. If nobody has to act, it belongs on a dashboard']],
 a:`On Friday no rows arrived, so the count was zero, and zero is not above 100. The alert worked as written. It measured failed payments, and there were no payments at all. An alert on bad data always needs a partner that checks that data is arriving.

I add a second alert: the newest payment is older than 30 minutes. And in the alert settings I define what an empty result means, because a query with a GROUP BY returns no row at all rather than zero.

The noisy night has another cause. Traffic was high, and the count went up and down around 100. A fixed count grows with the business. I use a rate, failed divided by all, over the last hour, and require a minimum number of payments. It notifies once, and again when it returns to OK.

Finally I write the first action into the message: which runbook, which query, who decides. The team muted it because it asked nothing of them.`,
 dq:'Who gets the alert if the query itself fails, for example after a column was renamed?',
 da:'The alert has a third state besides OK and Triggered: Error. Decide who hears about it, and test it. Run it as a service principal and not a person, so that it survives when somebody leaves. Also note that a workspace has a limit on simultaneous alert runs, 250 by default, and a run without a free slot is skipped.',
 src:['sql/user/alerts/create'], note:'Whether an Error state sends a notification by itself was not described on the page.'},

{id:'mon-job-alerts', day:10, w:1, h:'40 failure e-mails a night',
 q:`Every job sends an e-mail to the whole team on failure. There are about 40 a night, most of them retried successfully. Last week a job that normally takes 20 minutes hung for 9 hours, and there was no e-mail at all.

Design the notifications for 200 jobs. What pages a person at night, and what does not?`,
 r:[['X','A hanging job has not failed, so a failure notification never fires. It needs a duration warning and a timeout'],
    ['M','Task notifications can fire per attempt; mute them until the last retry. Job-level ones are not sent for failures that are retried'],
    ['D','Tiers: page only when a promise to users is at risk. Everything else becomes a ticket or a morning summary'],
    ['F','Destinations by tier: PagerDuty for tier 1, Slack for the owning team, defined in the bundle so that no job is without them'],
    ['P','Measure the alerts: how many per week, and how many led to action. Delete those that never do']],
 a:`Two different problems: too much noise, and a blind spot.

The noise comes from telling people about things that repaired themselves. I notify after the last retry only. Then 40 e-mails become perhaps three.

The blind spot is time. Nothing failed, so nothing was sent. Each important job gets an expected duration with a warning, say 40 minutes for a job that takes 20, and a timeout that ends it. A stopped run can be retried, a hanging one cannot.

Then tiers. Tier 1 is where a customer or a deadline is affected, such as invoices by 7 AM. It pages the person on call. Tier 2 goes to the owning team's channel and is handled in the morning. Tier 3 is only a line in a daily report.

I do not configure 200 jobs by hand. Notifications, timeout and owner are part of the bundle, and a check in CI rejects a job without them.

And because a job that never starts sends nothing, a freshness check on the final tables stands behind all of this.`,
 dq:'A run ends as "Succeeded with failures". Do you get your failure alert?',
 da:'No. That state counts as successful, so only a success notification covers it. It happens when a failed task is allowed not to fail the job, for example through run-if conditions. For critical tasks, put the notification on the task, or end the job with a task that checks the result.',
 src:['jobs/notifications'], note:'That run-if conditions are the usual cause is general knowledge, not from the page read.'},

{id:'mon-job-sql', day:10, w:1, code:1, h:'Write it: the unreliable jobs report',
 q:`Live coding, 8 minutes. Your manager wants every Monday: the ten least reliable jobs of the last 30 days, with name, number of runs, failure rate and median duration.

Write it with the system.lakeflow tables. There are two traps in these tables. Name them.`,
 r:[['D','job_run_timeline for the runs, jobs for the names, joined on workspace_id and job_id'],
    ['M','Trap one: long runs are split into several rows, and only the last has a result_state. Filter on IS NOT NULL to count runs, and sum over all rows for the duration'],
    ['M','Trap two: jobs is a history table (SCD2). Take the latest row per job by change_time, or the join multiplies the runs'],
    ['P','Count FAILED, ERROR and TIMED_OUT as failures, and require a minimum number of runs'],
    ['X','Regional tables with up to an hour of delay: jobs in other regions are missing. And a job that never ran is not in the timeline']],
 a:`WITH runs AS (
  SELECT workspace_id, job_id, run_id,
         MAX(result_state) AS state,
         SUM(timestampdiff(SECOND, period_start_time, period_end_time)) AS secs
  FROM system.lakeflow.job_run_timeline
  WHERE period_start_time >= current_date() - INTERVAL 30 DAYS
  GROUP BY ALL),
names AS (
  SELECT * FROM system.lakeflow.jobs
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY workspace_id, job_id ORDER BY change_time DESC) = 1)
SELECT n.name, COUNT(*) AS runs,
       AVG(IF(r.state IN ('FAILED','ERROR','TIMED_OUT'), 1, 0)) AS failure_rate,
       median(r.secs) / 60 AS median_minutes
FROM runs r LEFT JOIN names n USING (workspace_id, job_id)
WHERE r.state IS NOT NULL
GROUP BY r.workspace_id, r.job_id, n.name
HAVING runs >= 5
ORDER BY failure_rate DESC
LIMIT 10;

The first trap: a run of five hours has several rows, and all except the last have a null state. I group by run first, so MAX picks the one real state and SUM gives the full duration.

The second trap: jobs keeps every version of a job. Joining without choosing the latest row counts each run once per edit of the job. The failure rate then looks plausible and is wrong.`,
 dq:'Add the money: what did the failed runs cost? What do you need, and which jobs will be missing?',
 da:'Join system.billing.usage on workspace, job and run ID, matching the hours, and multiply by system.billing.list_prices for the valid period. This works for job compute and serverless. Runs on all-purpose clusters or SQL warehouses are not covered, because their cost cannot be assigned to one run that way.',
 src:['admin/system-tables/jobs','admin/system-tables/jobs-cost'], note:'The query was not run.'},

{id:'code-udf', day:10, w:1, code:1, h:'Write it: remove the Python UDF',
 q:`Live coding, 6 minutes. This runs on 2 billion rows and takes 3 hours:

@udf("string")
def tier(units):
    if units is None: return "unknown"
    if units > 1000000: return "large"
    if units > 10000: return "medium"
    return "small"

df.withColumn("tier", tier("units")).filter("tier = 'large'")

Rewrite it. Explain why it is slow, at the level of processes. When is a UDF still right, and which kind?`,
 r:[['F','Built-in expressions: F.when(...).otherwise(...), or CASE in SQL'],
    ['M','A Python UDF sends rows from the JVM to a separate Python process and back, converting them both ways, and runs row by row'],
    ['M','The engine cannot look inside it, so the filter on tier cannot become a filter on units, and no files are skipped'],
    ['D','Order of choice: built-in or SQL UDF, then pandas UDF (vectorized with Arrow), and a plain Python UDF last'],
    ['X','Null handling: in when() a null comparison is not true and falls through to otherwise, so null must be tested first']],
 a:`from pyspark.sql import functions as F

tier = (F.when(F.col("units").isNull(), "unknown")
         .when(F.col("units") > 1000000, "large")
         .when(F.col("units") > 10000, "medium")
         .otherwise("small"))

df.filter("units > 1000000").withColumn("tier", tier)

A Python UDF does not run inside Spark's engine. Each row is converted, sent to a Python worker process, handled by the interpreter, converted back and returned. For two billion rows that is most of the three hours.

The second cost is hidden. To the optimizer the function is a black box. It must compute tier for every row before it can filter. Written on the column itself, the filter uses file statistics and skips most of the data.

I put the null test first. NULL > 1000000 is not true, so a null would otherwise end up as "small".

A UDF is right when the logic has no built-in form, such as a special parser or a Python library. Then I use a pandas UDF, which moves data in Arrow batches and works on whole columns. If SQL analysts need the same rule, a SQL UDF in Unity Catalog is as fast as built-ins.`,
 dq:'The logic calls a model API for each row. Does a pandas UDF solve the problem?',
 da:'Only partly. The time is now spent waiting for the network. Batch the calls, limit how many run in parallel so that you do not hit rate limits, and make retries safe, since Spark can run a task twice and you would pay twice. Write results to a table keyed by input, so a restart continues. For models served on Databricks, ai_query does much of this.',
 src:['udf/','udf/pandas'], note:'The code was not run. That the optimizer cannot look inside a Python UDF is general Spark knowledge; the page did not discuss it.'},
/* Added Dec 25 from the gaps in the Dec 24 coaching session. */
{id:'al-modes', day:2, w:1, h:'Four switches for one new column',
 q:`Four teams run Auto Loader on the same feed. Tomorrow a new field, cached_tokens, appears. Team A uses the defaults and gives no schema. Team B gives a full schema and nothing else. Team C uses rescue. Team D uses failOnNewColumns.

For each team: does the stream stop, and where does the new value go? Why is it safe for team A to restart?`,
 r:[['D','A stops once and has the column after a restart. B keeps running and loses the field. C keeps running and keeps it in _rescued_data. D stops until a person acts'],
    ['M','A: the new column is written to the schema location before the stream fails, so the restart begins with the new schema'],
    ['M','A: the failed batch was never committed in the checkpoint, so its files are processed again. Nothing is lost and nothing is doubled'],
    ['X','B is the dangerous one: mode none is the default with a given schema. No error, no rescue, no trace in the table'],
    ['F','A and D belong in a job with retries or an alert. For B, set a rescued data column or pass the types as schema hints']],
 a:`Team A runs addNewColumns, the default without a schema. The stream stops with UnknownFieldException, and after a restart the column is there.

Team B gave a schema, so the default is none. The stream runs on, the field is ignored, and because no rescued data column is set, the value is not in the table at all. It still exists in the source files, as long as those are kept.

Team C uses rescue. The schema never changes and the stream never stops. The value is in _rescued_data and waits for someone to use it.

Team D stops, and a restart alone does not help. Somebody must update the schema or remove the file.

Why is the restart safe for A? Two separate notes are kept. The schema location already holds the new column. The checkpoint does not hold the failed batch as finished. So the same files are read again, now with the full schema. With retries on the job, this takes minutes and nobody wakes up.`,
 dq:'Team B notices after three weeks. How do they get the lost values back?',
 da:'From the source files, if they still exist. The checkpoint marks them as processed, so a restart will not read them. Read those files once as a batch with the new schema, and MERGE cached_tokens into the table by event_id. Then change the setup so that it cannot happen again.',
 src:['ingestion/cloud-object-storage/auto-loader/schema'], note:'The backfill steps are general practice, not from the docs page.'},

{id:'al-repair', day:3, w:1, h:'Fixed the code, reran the job, same wrong number',
 q:`For three days tokens arrived as text and were stored as NULL, with the original in _rescued_data. An engineer fixes the parser in the bronze stream and reruns the job. It is green. The three days are still wrong in silver and in the gold invoice table.

Why did the rerun change nothing? Give the repair step by step, without billing anything twice. Which alert would have caught this on day one?`,
 r:[['M','The checkpoint knows those files as processed. A rerun only picks up new files, so the old rows are never touched'],
    ['F','Repair in place: read the affected rows from bronze, take the value from _rescued_data, and MERGE into silver on event_id'],
    ['F','Then recompute gold for exactly those dates by replacing them, since gold does not notice a change in silver by itself'],
    ['X','Resetting the checkpoint or appending a backfill reloads everything and doubles the good rows'],
    ['P','Alert on the share of rows with rescued data or a NULL in a billing column. A log line is not an alert: somebody must be told']],
 a:`A stream remembers files, not mistakes. Those three days are marked as done in the checkpoint. The new code applies to new files only.

The values are not lost. They sit in _rescued_data in bronze, so I do not need the source.

One: select the affected rows, where tokens is NULL, _rescued_data is not, and the date is in the range. Two: extract and clean the value, and count how many rows cannot be parsed. Three: MERGE into silver on event_id, and update only tokens. Running it twice gives the same result. Four: recompute gold for those dates with an overwrite of exactly these dates. Five: compare with the raw count and with a normal week. If invoices went out, finance issues corrections.

The alert is a query every hour: the share of rows with rescued data or a NULL in tokens, per customer, with a notification to the owner of the table. Auto Loader rescuing a value is not an error, so no failure alert would ever fire.`,
 dq:'Silver is itself a streaming table that reads bronze. What does your MERGE into silver do to the gold stream that reads silver?',
 da:'A MERGE is not an append, so a stream that reads silver fails, or skips the commit if skipChangeCommits is set. In both cases gold does not get the correction by itself. That is why the plan recomputes gold for those dates explicitly, or makes gold a materialized view.',
 src:['ingestion/cloud-object-storage/auto-loader/schema','ingestion/cloud-object-storage/auto-loader/','structured-streaming/delta-lake','sql/user/alerts/create'], note:'The repair order is engineering judgment built on the documented checkpoint behaviour.'}
];
/* Focus areas, practised from the Program page. Listed weakest first. */
const AREAS = [
 {t:'Monitoring and alerting', ids:['mon-silent','mon-stream-lag','mon-sql-alert','mon-job-alerts','mon-dq-choice','mon-spark-ui','mon-eventlog','mon-query-history','mon-job-sql']},
 {t:'Data modeling', ids:['mod-pk','mod-late-dim','star-grain','metric-ratio','mod-obt','vault-sketch','vault-when']},
 {t:'Cost and performance', ids:['cost-mode','pruning','liquid-vs-partition','spill-size','perf-mv','cost-spike','predopt']},
 {t:'Writing code', ids:['code-merge','scd2-asof','code-udf','code-test','mon-query-history','mon-job-sql']}
];
for (const c of CARDS) c.links = (c.src||[]).map(s => (c.srcFix && c.srcFix[s]) || DOCS + s);
if (typeof module !== 'undefined') module.exports = {DAYS, CARDS, AREAS};
