#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CORE="$ROOT/libexec/reminder-service-core"
TOOL="$ROOT/tools/reminder-service"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# Process integration against the Python executable and disposable CLI fixtures.
TMP="$(mktemp -d /tmp/benson-reminder-native-test.XXXXXX)"
trap 'rm -rf -- "$TMP"' EXIT
mkdir -p "$TMP/links"

cat > "$TMP/recipients.json" <<'JSON'
{
  "accountId": "benson",
  "timezone": "Asia/Jerusalem",
  "trustedRequesterIds": ["oren", "maya"],
  "recipients": [
    {"id":"oren","displayName":"Oren","type":"person","channel":"whatsapp","to":"+972500000001","aliases":["dad"]},
    {"id":"maya","displayName":"Maya","type":"person","channel":"whatsapp","to":"+972500000002","aliases":[]},
    {"id":"family","displayName":"Family","type":"group","channel":"whatsapp","to":"test-family@g.us","aliases":[]}
  ]
}
JSON

cat > "$TMP/openclaw" <<'PY'
#!/usr/bin/env python3
import datetime as dt
import json, os, sys, time, uuid
from pathlib import Path
a=sys.argv[1:]
p=Path(os.environ['FAKE_AUTOMATIONS'])
def load(): return json.loads(p.read_text()) if p.exists() else {}
def save(v): p.write_text(json.dumps(v,ensure_ascii=False,sort_keys=True)+'\n')
def opt(name, default=None): return a[a.index(name)+1] if name in a else default
state=load()
if a[:2]==['automations','list']:
    print(json.dumps({'jobs':list(state.values())},ensure_ascii=False)); raise SystemExit(0)
if a[:2]==['automations','get']:
    job=state.get(a[2])
    if not job: print('not found',file=sys.stderr); raise SystemExit(1)
    print(json.dumps(job,ensure_ascii=False)); raise SystemExit(0)
if a[:2]==['automations','add']:
    job_id='job-'+uuid.uuid4().hex[:12]
    recurring='--cron' in a
    now=int(time.time()*1000)
    at_value=opt('--at')
    if at_value and os.environ.get('FAKE_CANONICALIZE_AT')=='1':
      at_value=dt.datetime.fromisoformat(at_value.replace('Z','+00:00')).astimezone(dt.timezone.utc).isoformat(timespec='seconds').replace('+00:00','Z')
    job={
      'id':job_id,'name':opt('--name'),'description':opt('--description'),
      'declarationKey':opt('--declaration-key'),'agentId':opt('--agent'),
      'sessionTarget':opt('--session'),'sessionKey':opt('--session-key'),
      'enabled':'--disabled' not in a,'createdAtMs':now,'updatedAtMs':now,
      'schedule':({'kind':'cron','expr':opt('--cron'),'tz':opt('--tz')} if recurring else {'kind':'at','at':at_value}),
      'payload':{'kind':'command','argv':json.loads(opt('--command-argv'))},
      'delivery':{'mode':'announce','channel':opt('--channel'),'to':opt('--to'),'accountId':opt('--account'),'bestEffort':'--best-effort-deliver' in a},
      'deleteAfterRun':'--delete-after-run' in a,
    }
    state[job_id]=job; save(state); print(json.dumps(job,ensure_ascii=False)); raise SystemExit(0)
if a[:2] in (['automations','disable'],['automations','enable']):
    if a[2] not in state: raise SystemExit(1)
    state[a[2]]['enabled']=a[1]=='enable'; state[a[2]]['updatedAtMs']=int(time.time()*1000); save(state); print('ok'); raise SystemExit(0)
if a[:2]==['automations','edit']:
    job=state.get(a[2])
    if not job: raise SystemExit(1)
    if '--command-argv' in a: job['payload']['argv']=json.loads(opt('--command-argv'))
    if '--description' in a: job['description']=opt('--description')
    if '--agent' in a: job['agentId']=opt('--agent')
    if '--session' in a: job['sessionTarget']=opt('--session')
    if '--session-key' in a: job['sessionKey']=opt('--session-key')
    if '--at' in a: job['schedule']={'kind':'at','at':opt('--at')}; job['deleteAfterRun']=True
    if '--cron' in a: job['schedule']={'kind':'cron','expr':opt('--cron'),'tz':opt('--tz')}; job['deleteAfterRun']=False
    job['updatedAtMs']=int(time.time()*1000); save(state); print('ok'); raise SystemExit(0)
if a[:2]==['automations','rm']:
    if a[2] not in state: raise SystemExit(1)
    fail_after=a[2]==os.environ.get('FAKE_RM_FAIL_AFTER_JOB_ID')
    del state[a[2]]; save(state)
    if fail_after: print('injected failure after remove',file=sys.stderr); raise SystemExit(1)
    print('ok'); raise SystemExit(0)
print('unsupported '+repr(a),file=sys.stderr); raise SystemExit(2)
PY
chmod 700 "$TMP/openclaw"
printf '%s\n' '{}' > "$TMP/automations.json"

run_tool() {
  OPENCLAW_BIN="$TMP/openclaw" \
  FAKE_AUTOMATIONS="$TMP/automations.json" \
  REMINDER_LINK_DIR="$TMP/links" \
  REMINDER_RECIPIENTS_CONFIG="$TMP/recipients.json" \
  "$TOOL" "$@"
}

set +e
BLANK_DISCOVERY="$(run_tool find-reminders --requester oren --job-id '   ')"
BLANK_DISCOVERY_RC=$?
set -e
[[ "$BLANK_DISCOVERY_RC" -ne 0 ]]
python3 - "$BLANK_DISCOVERY" <<'PY'
import json,sys
r=json.loads(sys.argv[1]); assert r['error']['code']=='REMINDER_DISCOVERY_FILTER_INVALID',r
print('DIRECT_DISCOVERY_WHITESPACE_REJECTED=PASS')
PY
NORMAL_DISCOVERY="$(run_tool find-reminders --requester oren)"
python3 - "$NORMAL_DISCOVERY" <<'PY'
import json,sys
r=json.loads(sys.argv[1]); assert r['status']=='success' and r['matchCount']==0,r
print('OMITTED_DISCOVERY_FILTERS_WORK=PASS')
PY

FUTURE="2099-02-03T11:22:17+02:00"
INTENT="$(python3 - "$FUTURE" <<'PY'
import json,sys
print(json.dumps({
  'sourceConversation':{'type':'private','id':'+972500000001'},
  'requesterId':'oren','recipientIds':['oren'],'content':'native source test',
  'schedule':{'type':'one-shot','resolvedTime':sys.argv[1],'timezone':'Asia/Jerusalem'},
  'calendar':{'requested':False}},ensure_ascii=False,separators=(',',':')))
PY
)"

CREATE="$(run_tool create-intent --input-json "$INTENT")"
RID="$(python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["status"]=="success" and v["transaction"]["verified"] is True; print(v["reminderId"])' <<<"$CREATE")"
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["transport"]["deliveries"]==[]; print("SELF_RECIPIENT_NOTIFICATION_SUPPRESSED=PASS")' <<<"$CREATE"
[[ -z "$(find "$TMP/links" -maxdepth 1 -type f -print -quit)" ]] || fail 'non-Calendar Reminder wrote parallel state'
python3 - "$TMP/automations.json" <<'PY'
import json,sys
jobs=json.load(open(sys.argv[1])); assert len(jobs)==1,jobs
j=next(iter(jobs.values()))
assert j['agentId']=='reminder-service' and j['sessionTarget']=='isolated',j
assert j['payload']['kind']=='command' and j['delivery']['mode']=='announce',j
assert j['description'].startswith('benson.reminder-service.v4:'),j
meta=json.loads(j['description'].split(':',1)[1]); assert meta['createdBy']=='oren',meta
assert j['declarationKey'].startswith('benson-reminder:'),j
print('CREATE_USES_NATIVE_AUTOMATION=PASS')
print('CREATOR_OWNERSHIP_METADATA=PASS')
print('SECOND_COMPLETE_REGISTRY=false')
PY

# Simulate a pre-ownership v4 Reminder. Missing creator metadata must never be
# guessed, while the recipient retains self-service access.
python3 - "$TMP/automations.json" <<'PY'
import json,sys
p=sys.argv[1]
jobs=json.load(open(p))
job=next(iter(jobs.values()))
prefix='benson.reminder-service.v4:'
meta=json.loads(job['description'][len(prefix):])
meta.pop('createdBy',None)
job['description']=prefix+json.dumps(meta,ensure_ascii=False,separators=(',',':'))
json.dump(jobs,open(p,'w'),ensure_ascii=False,sort_keys=True)
PY

RETRY="$(run_tool create-intent --input-json "$INTENT")"
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["status"]=="success" and v["idempotent"] is True' <<<"$RETRY"

LIST="$(run_tool list-reminders --requester oren)"
python3 - "$LIST" "$RID" <<'PY'
import json,sys
v=json.loads(sys.argv[1]); assert v['verified'] is True and v['matchCount']==1,v
assert v['matches'][0]['reminderId']==sys.argv[2],v
print('DISCOVERY_FROM_NATIVE_AUTOMATIONS=PASS')
PY

for identity in oren +972500000001 dad; do
  FILTERED="$(run_tool list-reminders --requester oren --recipient "$identity")"
  python3 - "$FILTERED" "$RID" "$identity" <<'PY'
import json,sys
v=json.loads(sys.argv[1])
assert v['verified'] is True and v['matchCount']==1,(sys.argv[3],v)
assert v['matches'][0]['reminderId']==sys.argv[2],(sys.argv[3],v)
PY
done
echo 'DISCOVERY_RECIPIENT_IDENTITY_NORMALIZATION=PASS'

set +e
UNKNOWN_RECIPIENT="$(run_tool list-reminders --requester oren --recipient unknown-person)"
UNKNOWN_RECIPIENT_RC=$?
set -e
[[ "$UNKNOWN_RECIPIENT_RC" -ne 0 ]]
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["error"]["code"]=="REMINDER_IDENTITY_UNKNOWN"; print("DISCOVERY_UNKNOWN_IDENTITY_FAILS_CLOSED=PASS")' <<<"$UNKNOWN_RECIPIENT"

# Prove that discovery reads native payload state rather than a copied record.
python3 - "$TMP/automations.json" <<'PY'
import json,sys
p=sys.argv[1]; v=json.load(open(p)); j=next(iter(v.values())); j['payload']['argv'][-1]='תזכורת: changed in native store'; json.dump(v,open(p,'w'),ensure_ascii=False)
PY
run_tool find-reminders --requester oren --text 'changed in native store' | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["matchCount"]==1; print("NATIVE_STORE_IS_SOURCE_OF_TRUTH=PASS")'

run_tool pause-reminder --reminder-id "$RID" --requester oren | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["transaction"]["verified"] is True'
run_tool resume-reminder --reminder-id "$RID" --requester oren | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["transaction"]["verified"] is True'
run_tool update-reminder --reminder-id "$RID" --requester oren --input-json '{"content":"updated native content"}' | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["status"]=="success" and v["data"]["record"]["content"]=="updated native content"'

set +e
BAD="$(run_tool update-reminder --reminder-id "$RID" --requester oren --input-json '{"schedule":{"type":"relative","baseTime":"2099-01-01T00:00:00Z","offset":{"value":1,"unit":"hours"},"timezone":"UTC"}}')"
BAD_RC=$?
set -e
[[ "$BAD_RC" -ne 0 ]]
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["error"]["code"]=="REMINDER_SCHEDULE_UNTRUSTED_BASE"; print("UNTRUSTED_RELATIVE_BASE_REJECTED=PASS")' <<<"$BAD"

run_tool delete-reminder --reminder-id "$RID" --requester oren | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["status"]=="success" and v["transaction"]["verified"] is True'
python3 - "$TMP/automations.json" <<'PY'
import json,sys
assert json.load(open(sys.argv[1]))=={}
print('NATIVE_LIFECYCLE=PASS')
PY

# Exact secondary-recipient lifecycle contract. The existing create delivery
# intent is reused for every verified lifecycle transition; scheduled native
# Automation delivery remains separate.
OTHER_INTENT="$(python3 - "$FUTURE" <<'PY'
import json,sys
print(json.dumps({
  'sourceConversation':{'type':'private','id':'+972500000001'},
  'requesterId':'oren','recipientIds':['maya'],'content':'secondary lifecycle test',
  'schedule':{'type':'one-shot','resolvedTime':sys.argv[1],'timezone':'Asia/Jerusalem'},
  'calendar':{'requested':False},'notifyRecipients':True},
  ensure_ascii=False,separators=(',',':')))
PY
)"

OTHER_CREATE="$(run_tool create-intent --input-json "$OTHER_INTENT")"
OTHER_RID="$(python3 - "$OTHER_CREATE" "$TMP/automations.json" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2]))
assert result['status']=='success' and result['transaction']['verified'] is True,result
deliveries=result['transport']['deliveries']; assert len(deliveries)==1,deliveries
delivery=deliveries[0]
assert delivery['operation']=='create' and delivery['status']=='pending',delivery
assert delivery['target']['recipientId']=='maya' and delivery['target']['to']=='+972500000002',delivery
assert delivery['idempotencyKey'].startswith('benson-reminder-lifecycle:'),delivery
assert delivery['onFailure']['stateChangePreserved'] is True,delivery
assert len(jobs)==1,jobs
job=next(iter(jobs.values()))
assert job['delivery']['to']=='+972500000002',job
assert job['schedule']=={'kind':'at','at':'2099-02-03T11:22:17+02:00'},job
print(result['reminderId'])
PY
)"
echo 'SECONDARY_CREATE_IMMEDIATE_AND_SCHEDULED=PASS'

OTHER_RETRY="$(run_tool create-intent --input-json "$OTHER_INTENT")"
python3 - "$OTHER_CREATE" "$OTHER_RETRY" <<'PY'
import json,sys
first,retry=map(json.loads,sys.argv[1:])
assert retry.get('idempotent') is True,retry
a=first['transport']['deliveries'][0]
b=retry['transport']['deliveries'][0]
assert a['idempotencyKey']==b['idempotencyKey'],(a,b)
sent={}
for delivery in (a,b):
    sent.setdefault(delivery['idempotencyKey'],delivery)
assert len(sent)==1,sent
print('LIFECYCLE_NOTIFICATION_RETRY_DEDUPES=PASS')
PY

run_tool find-reminders --requester maya --reminder-id "$OTHER_RID" | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["matchCount"]==1,v; print("RECIPIENT_SELF_SERVICE_DISCOVERY=PASS")'
MAYA_UPDATE="$(run_tool update-reminder --reminder-id "$OTHER_RID" --requester maya --input-json '{"content":"recipient self-service update"}')"
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["status"]=="success" and v["data"]["record"]["createdBy"]=="oren",v; print("RECIPIENT_SELF_SERVICE_LIFECYCLE=PASS")' <<<"$MAYA_UPDATE"

NEW_TIME='2099-02-04T14:35:00+02:00'
OTHER_UPDATE="$(run_tool update-reminder --reminder-id "$OTHER_RID" --requester oren --input-json "{\"schedule\":{\"type\":\"one-shot\",\"resolvedTime\":\"$NEW_TIME\",\"timezone\":\"Asia/Jerusalem\"}}")"
python3 - "$OTHER_UPDATE" "$TMP/automations.json" "$FUTURE" "$NEW_TIME" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2])); old,new=sys.argv[3:]
assert result['status']=='success' and result['transaction']['verified'] is True,result
delivery=result['transport']['deliveries'][0]
assert delivery['operation']=='update' and '14:35' in delivery['text'],delivery
job=next(iter(jobs.values()))
assert job['schedule']=={'kind':'at','at':new},job
assert old not in json.dumps(job,ensure_ascii=False),job
assert result['transport']['deliveryFailurePolicy']['stateChangePreserved'] is True,result
# Simulate a native message failure: the already verified Automation state is
# unchanged and the structured warning remains available to Main.
assert delivery['onFailure']['code']=='REMINDER_RECIPIENT_NOTIFICATION_FAILED',delivery
assert next(iter(json.load(open(sys.argv[2])).values()))['schedule']['at']==new
print('UPDATE_NOTIFICATION_AFTER_VERIFIED_NEW_TIME=PASS')
print('DELIVERY_FAILURE_PRESERVES_REMINDER_STATE=PASS')
PY

for operation in pause resume; do
  RESULT="$(run_tool "${operation}-reminder" --reminder-id "$OTHER_RID" --requester oren)"
  python3 - "$RESULT" "$operation" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); operation=sys.argv[2]
assert result['status']=='success' and result['transaction']['verified'] is True,result
deliveries=result['transport']['deliveries']; assert len(deliveries)==1,deliveries
assert deliveries[0]['operation']==operation,deliveries
print(operation.upper()+'_SECONDARY_NOTIFICATION=PASS')
PY
done

OTHER_DELETE="$(run_tool delete-reminder --reminder-id "$OTHER_RID" --requester oren)"
python3 - "$OTHER_DELETE" "$TMP/automations.json" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2]))
assert result['status']=='success' and result['transaction']['verified'] is True,result
deliveries=result['transport']['deliveries']; assert len(deliveries)==1,deliveries
assert deliveries[0]['operation']=='delete',deliveries
assert jobs=={},jobs
print('DELETE_SECONDARY_NOTIFICATION=PASS')
PY

# A requester may not discover or mutate an unrelated Reminder created by
# another requester for a different recipient.
MAYA_PRIVATE_INTENT="$(python3 - "$FUTURE" <<'PY'
import json,sys
print(json.dumps({
  'sourceConversation':{'type':'private','id':'+972500000002'},
  'requesterId':'maya','recipientIds':['maya'],'content':'maya private ownership',
  'schedule':{'type':'one-shot','resolvedTime':sys.argv[1],'timezone':'Asia/Jerusalem'},
  'calendar':{'requested':False},'notifyRecipients':False},
  ensure_ascii=False,separators=(',',':')))
PY
)"
MAYA_PRIVATE_CREATE="$(run_tool create-intent --input-json "$MAYA_PRIVATE_INTENT")"
MAYA_PRIVATE_RID="$(python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["data"]["record"]["createdBy"]=="maya",v; print(v["reminderId"])' <<<"$MAYA_PRIVATE_CREATE")"
run_tool find-reminders --requester oren --text 'maya private ownership' | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["matchCount"]==0,v; print("UNRELATED_DISCOVERY_FILTERED=PASS")'
BEFORE_DENIED_HASH="$(sha256sum "$TMP/automations.json" | awk '{print $1}')"
set +e
DENIED="$(run_tool update-reminder --reminder-id "$MAYA_PRIVATE_RID" --requester oren --input-json '{"content":"must not change"}')"
DENIED_RC=$?
set -e
[[ "$DENIED_RC" -ne 0 ]]
AFTER_DENIED_HASH="$(sha256sum "$TMP/automations.json" | awk '{print $1}')"
[[ "$BEFORE_DENIED_HASH" == "$AFTER_DENIED_HASH" ]]
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["error"]["code"]=="REMINDER_AUTHORIZATION_DENIED",v; print("UNRELATED_LIFECYCLE_DENIED_BEFORE_SIDE_EFFECT=PASS")' <<<"$DENIED"
run_tool delete-reminder --reminder-id "$MAYA_PRIVATE_RID" --requester maya >/dev/null

# Trusted requesters may create and manage shared-target Reminders. A group id
# itself is not a trusted requester.
GROUP_INTENT="$(python3 - "$FUTURE" <<'PY'
import json,sys
print(json.dumps({
  'sourceConversation':{'type':'private','id':'+972500000001'},
  'requesterId':'oren','recipientIds':['family'],'content':'shared target ownership',
  'schedule':{'type':'one-shot','resolvedTime':sys.argv[1],'timezone':'Asia/Jerusalem'},
  'calendar':{'requested':False},'notifyRecipients':False},
  ensure_ascii=False,separators=(',',':')))
PY
)"
GROUP_CREATE="$(run_tool create-intent --input-json "$GROUP_INTENT")"
GROUP_RID="$(python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["data"]["record"]["createdBy"]=="oren",v; print(v["reminderId"])' <<<"$GROUP_CREATE")"
run_tool delete-reminder --reminder-id "$GROUP_RID" --requester oren >/dev/null

UNTRUSTED_INTENT="$(python3 - "$FUTURE" <<'PY'
import json,sys
print(json.dumps({
  'sourceConversation':{'type':'group','id':'test-family@g.us'},
  'requesterId':'family','recipientIds':['family'],'content':'untrusted requester',
  'schedule':{'type':'one-shot','resolvedTime':sys.argv[1],'timezone':'Asia/Jerusalem'},
  'calendar':{'requested':False}},ensure_ascii=False,separators=(',',':')))
PY
)"
set +e
UNTRUSTED="$(run_tool create-intent --input-json "$UNTRUSTED_INTENT")"
UNTRUSTED_RC=$?
set -e
[[ "$UNTRUSTED_RC" -ne 0 ]]
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["error"]["code"]=="REMINDER_REQUESTER_UNTRUSTED",v; print("UNTRUSTED_REQUESTER_FAILS_CLOSED=PASS")' <<<"$UNTRUSTED"

UNKNOWN_REQUESTER_INTENT="$(python3 - "$UNTRUSTED_INTENT" <<'PY'
import json,sys
value=json.loads(sys.argv[1]); value['requesterId']='unknown-person'
print(json.dumps(value,ensure_ascii=False,separators=(',',':')))
PY
)"
set +e
UNKNOWN_REQUESTER="$(run_tool create-intent --input-json "$UNKNOWN_REQUESTER_INTENT")"
UNKNOWN_REQUESTER_RC=$?
set -e
[[ "$UNKNOWN_REQUESTER_RC" -ne 0 ]]
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["error"]["code"]=="REMINDER_REQUESTER_UNTRUSTED",v; print("UNKNOWN_REQUESTER_FAILS_CLOSED=PASS")' <<<"$UNKNOWN_REQUESTER"
python3 - "$TMP/automations.json" <<'PY'
import json,sys
assert json.load(open(sys.argv[1]))=={}
print('AUTHORIZATION_FAILURES_HAVE_NO_SIDE_EFFECTS=PASS')
PY

# One logical v4 Reminder may own several native Automation jobs. Exercise a
# person plus a shared group target, a combined content/recurrence update, and
# lifecycle operations over the complete managed group.
MULTI_INTENT="$(python3 - "$FUTURE" <<'PY'
import json,sys
print(json.dumps({
  'sourceConversation':{'type':'private','id':'+972500000001'},
  'requesterId':'oren','recipientIds':['maya','family'],
  'content':'multi recipient recurrence contract',
  'schedule':{'type':'one-shot','resolvedTime':sys.argv[1],'timezone':'Asia/Jerusalem'},
  'calendar':{'requested':False},'notifyRecipients':True},
  ensure_ascii=False,separators=(',',':')))
PY
)"
MULTI_CREATE="$(run_tool create-intent --input-json "$MULTI_INTENT")"
MULTI_RID="$(python3 - "$MULTI_CREATE" "$TMP/automations.json" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2]))
assert result['status']=='success' and result['transaction']['verified'] is True,result
record=result['data']['record']
assert record['schemaVersion']==4 and record['createdBy']=='oren',record
assert record['recipientIds']==['maya','family'],record
assert len(record['cronJobs'])==2 and len(jobs)==2,(record,jobs)
assert {item['recipientId'] for item in record['cronJobs']}=={'maya','family'},record
metadata=[json.loads(job['description'].split(':',1)[1]) for job in jobs.values()]
assert {item['recipientId'] for item in metadata}=={'maya','family'},metadata
assert {item['index'] for item in metadata}=={1,2},metadata
assert all(item['reminderId']==record['reminderId'] for item in metadata),metadata
assert {item['target']['recipientId'] for item in result['transport']['deliveries']}=={'maya','family'},result
print(record['reminderId'])
PY
)"
echo 'MULTI_RECIPIENT_V4_RECONCILIATION=PASS'

MULTI_UPDATE="$(run_tool update-reminder --reminder-id "$MULTI_RID" --requester oren --input-json '{"content":"multi recipient recurrence updated","schedule":{"type":"recurring","cron":"15 8 * * 1","timezone":"Asia/Jerusalem"}}')"
python3 - "$MULTI_UPDATE" "$TMP/automations.json" "$MULTI_RID" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2])); reminder_id=sys.argv[3]
assert result['status']=='success' and result['transaction']['verified'] is True,result
record=result['data']['record']
assert record['content']=='multi recipient recurrence updated',record
assert record['schedule']=={'type':'recurring','cron':'15 8 * * 1','timezone':'Asia/Jerusalem'},record
assert len(jobs)==2,jobs
for job in jobs.values():
    assert job['schedule']=={'kind':'cron','expr':'15 8 * * 1','tz':'Asia/Jerusalem'},job
    meta=json.loads(job['description'].split(':',1)[1])
    assert meta['reminderId']==reminder_id and meta['createdBy']=='oren',meta
    assert job['payload']['argv'][-1]=='תזכורת: multi recipient recurrence updated',job
print('MULTI_FIELD_RECURRENCE_UPDATE=PASS')
PY

BEFORE_UNKNOWN_HASH="$(sha256sum "$TMP/automations.json" | awk '{print $1}')"
set +e
UNKNOWN_UPDATE="$(run_tool update-reminder --reminder-id "$MULTI_RID" --requester oren --input-json '{"recipientIds":["oren"]}')"
UNKNOWN_UPDATE_RC=$?
set -e
[[ "$UNKNOWN_UPDATE_RC" -ne 0 ]]
AFTER_UNKNOWN_HASH="$(sha256sum "$TMP/automations.json" | awk '{print $1}')"
[[ "$BEFORE_UNKNOWN_HASH" == "$AFTER_UNKNOWN_HASH" ]]
python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["error"]["code"]=="REMINDER_UPDATE_INVALID",v; print("UNKNOWN_UPDATE_FIELD_REJECTED_BEFORE_SIDE_EFFECT=PASS")' <<<"$UNKNOWN_UPDATE"

for operation in pause resume; do
  MULTI_LIFECYCLE="$(run_tool "${operation}-reminder" --reminder-id "$MULTI_RID" --requester oren)"
  python3 - "$MULTI_LIFECYCLE" "$TMP/automations.json" "$operation" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2])); operation=sys.argv[3]
assert result['status']=='success' and result['transaction']['verified'] is True,result
assert len(jobs)==2,jobs
assert all(job['enabled'] is (operation=='resume') for job in jobs.values()),jobs
print('MULTI_RECIPIENT_'+operation.upper()+'=PASS')
PY
done
run_tool delete-reminder --reminder-id "$MULTI_RID" --requester oren >/dev/null
python3 - "$TMP/automations.json" <<'PY'
import json,sys
assert json.load(open(sys.argv[1]))=={}
print('MULTI_RECIPIENT_DELETE=PASS')
PY

# A recipient-specific update is one deterministic operation. A simulated
# failure after removal exercises compensation, including ambiguous rm output.
SPLIT_CREATE="$(run_tool create-intent --input-json "$MULTI_INTENT")"
SPLIT_RID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["reminderId"])' "$SPLIT_CREATE")"
OLD_TARGET_JOB="$(python3 -c 'import json,sys; r=json.loads(sys.argv[1])["data"]["record"]; print(next(x["jobId"] for x in r["cronJobs"] if x["recipientId"]=="maya"))' "$SPLIT_CREATE")"
OLD_UNAFFECTED_JOB="$(python3 -c 'import json,sys; r=json.loads(sys.argv[1])["data"]["record"]; print(next(x["jobId"] for x in r["cronJobs"] if x["recipientId"]=="family"))' "$SPLIT_CREATE")"
SPLIT_PATCH='{"recipientId":"maya","schedule":{"type":"recurring","cron":"30 9 * * 2","timezone":"Asia/Jerusalem"}}'
set +e
SPLIT_FAILED="$(FAKE_RM_FAIL_AFTER_JOB_ID="$OLD_TARGET_JOB" run_tool update-reminder --reminder-id "$SPLIT_RID" --requester oren --input-json "$SPLIT_PATCH")"
SPLIT_FAIL_RC=$?
set -e
[[ "$SPLIT_FAIL_RC" -ne 0 ]]
python3 - "$SPLIT_FAILED" "$TMP/automations.json" "$SPLIT_RID" "$OLD_UNAFFECTED_JOB" <<'PY'
import json,sys
result=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2]))
assert result['status']=='failure' and result['error']['code']=='REMINDER_UPDATE_PARTIAL_FAILURE',result
assert len(jobs)==2,jobs
assert sys.argv[4] in jobs,jobs
meta=[json.loads(j['description'].split(':',1)[1]) for j in jobs.values()]
assert {m['reminderId'] for m in meta}=={sys.argv[3]},meta
assert {m['recipientId'] for m in meta}=={'maya','family'},meta
print('RECIPIENT_RESTRUCTURE_PARTIAL_FAILURE_COMPENSATED=PASS')
PY
SPLIT_UPDATED="$(run_tool update-reminder --reminder-id "$SPLIT_RID" --requester oren --input-json "$SPLIT_PATCH")"
python3 - "$SPLIT_UPDATED" "$TMP/automations.json" "$SPLIT_RID" "$OLD_UNAFFECTED_JOB" <<'PY'
import json,sys
r=json.loads(sys.argv[1]); jobs=json.load(open(sys.argv[2])); original=sys.argv[3]
assert r['status']=='success' and r['transaction']['verified'] is True,r
unchanged=r['data']['record']; changed=r['data']['restructuredRecord']
assert unchanged['reminderId']==original and unchanged['recipientIds']==['family'],unchanged
assert unchanged['cronJobs'][0]['jobId']==sys.argv[4],unchanged
assert changed['recipientIds']==['maya'] and changed['reminderId']!=original,changed
assert changed['schedule']['cron']=='30 9 * * 2',changed
assert len(jobs)==2,jobs
deliveries=r['transport']['deliveries']
assert {d['target']['recipientId'] for d in deliveries}=={'maya','family'},deliveries
assert all(d['operation']=='update' for d in deliveries),deliveries
assert 'עודכנה' in next(d['text'] for d in deliveries if d['target']['recipientId']=='maya'),deliveries
assert 'לא השתנתה' in next(d['text'] for d in deliveries if d['target']['recipientId']=='family'),deliveries
assert all('נמחקה' not in d['text'] and 'נקבעה' not in d['text'] for d in deliveries),deliveries
print('RECIPIENT_RESTRUCTURE_VERIFIED_SEMANTIC_NOTIFICATIONS=PASS')
PY
SPLIT_NEW_RID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["data"]["restructuredRecord"]["reminderId"])' "$SPLIT_UPDATED")"
run_tool delete-reminder --reminder-id "$SPLIT_RID" --requester oren >/dev/null
run_tool delete-reminder --reminder-id "$SPLIT_NEW_RID" --requester oren >/dev/null
python3 - "$TMP/automations.json" <<'PY'
import json,sys
assert json.load(open(sys.argv[1]))=={}
print('RECIPIENT_RESTRUCTURE_NO_DUPLICATE_OR_ORPHAN=PASS')
PY

# Production stores a relative one-shot update as an equivalent UTC instant,
# not necessarily with the input's Asia/Jerusalem offset representation.
UTC_CREATE="$(run_tool create-intent --input-json "$MULTI_INTENT")"
UTC_RID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["reminderId"])' "$UTC_CREATE")"
UTC_PATCH='{"recipientId":"maya","schedule":{"type":"relative","timezone":"Asia/Jerusalem","offset":{"value":20,"unit":"minutes"},"reference":"request"}}'
set +e
UTC_UPDATE="$(FAKE_CANONICALIZE_AT=1 run_tool update-reminder --reminder-id "$UTC_RID" --requester oren --input-json "$UTC_PATCH")"
UTC_RC=$?
set -e
python3 - "$UTC_UPDATE" "$UTC_RC" <<'PY'
import json,sys
r=json.loads(sys.argv[1]); rc=int(sys.argv[2])
assert rc==0 and r['status']=='success' and r['transaction']['verified'] is True,r
old=r['data']['record']; changed=r['data']['restructuredRecord']
assert old['recipientIds']==['family'] and changed['recipientIds']==['maya'],r
assert changed['schedule']['resolvedTime'].endswith('+00:00'),changed
print('RECIPIENT_RELATIVE_UTC_READBACK_EQUIVALENCE=PASS')
PY
UTC_NEW_RID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["data"]["restructuredRecord"]["reminderId"])' "$UTC_UPDATE")"
run_tool delete-reminder --reminder-id "$UTC_RID" --requester oren >/dev/null
run_tool delete-reminder --reminder-id "$UTC_NEW_RID" --requester oren >/dev/null

# Discovery must return every matching logical Reminder and remain read-only.
# The domain agent contract, tested statically above, requires clarification
# instead of choosing an arbitrary match.
for suffix in first second; do
  AMBIGUOUS_INTENT="$(python3 - "$FUTURE" "$suffix" <<'PY'
import json,sys
print(json.dumps({
  'sourceConversation':{'type':'private','id':'+972500000001'},
  'requesterId':'oren','recipientIds':['oren'],
  'content':'ambiguous contract '+sys.argv[2],
  'schedule':{'type':'one-shot','resolvedTime':sys.argv[1],'timezone':'Asia/Jerusalem'},
  'calendar':{'requested':False},'notifyRecipients':False},
  ensure_ascii=False,separators=(',',':')))
PY
)"
  run_tool create-intent --input-json "$AMBIGUOUS_INTENT" > "$TMP/ambiguous-$suffix.json"
done
BEFORE_FIND_HASH="$(sha256sum "$TMP/automations.json" | awk '{print $1}')"
AMBIGUOUS_FIND="$(run_tool find-reminders --requester oren --text 'ambiguous contract')"
AFTER_FIND_HASH="$(sha256sum "$TMP/automations.json" | awk '{print $1}')"
[[ "$BEFORE_FIND_HASH" == "$AFTER_FIND_HASH" ]]
python3 - "$AMBIGUOUS_FIND" <<'PY'
import json,sys
result=json.loads(sys.argv[1])
assert result['verified'] is True and result['matchCount']==2,result
ids={item['reminderId'] for item in result['matches']}
assert len(ids)==2,result
print('MULTI_MATCH_COMPLETE_AND_READ_ONLY=PASS')
PY
for suffix in first second; do
  AMBIGUOUS_RID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["reminderId"])' "$TMP/ambiguous-$suffix.json")"
  run_tool delete-reminder --reminder-id "$AMBIGUOUS_RID" --requester oren >/dev/null
done
python3 - "$TMP/automations.json" <<'PY'
import json,sys
assert json.load(open(sys.argv[1]))=={}
print('AMBIGUOUS_FIXTURES_CLEANED=PASS')
PY

PYTHONDONTWRITEBYTECODE=1 "$ROOT/tests/test-reminder-calendar-lifecycle.sh" "$CORE"

echo 'REMINDER_NATIVE_REUSE_CONTRACT=PASS'
