#!/usr/bin/env node
/**
 * ISSUE #108 / #109 — where are `Doubao-Seed-Code` and `qwen3.8-flash` served?
 *
 * READ-ONLY, ZERO COMPLETION COST. Only the two rosters are read:
 *   - the WIRE roster  (`POST /api/ide/v1/get_detail_param`, per function)
 *   - the REMOTE directory (`GET /api/remote/v1/models`)
 * No chat request is made, so no credits are spent.
 *
 * The two issues disagree about the SAME model class:
 *   #108: Seed-Code only needs to move to `chat_v3`            (reporter: works)
 *   #109: qwen3.8-flash still 4001 on `chat_v3` / `solo_agent` (reporter: fails)
 * Both were reported against 4.19.3. This script answers, from the live
 * account, which functions' rosters actually NAME each config — the fact both
 * reports are arguing about.
 */
import { readFile } from 'node:fs/promises'
import { decrypt } from './decrypt-block.js'

const mod = await import('../lib/index.js')
const { buildTraeCnHeaders, traeEndpoint, REGION_GATEWAYS, TRAE_SOLO_MODELS_PATH, TRAE_CHANNEL_PRIORITY } = mod

const TARGETS = ['Doubao-Seed-Code', 'Doubao_1_6', 'qwen3.8-flash', 'qwen-3.8-flash']

const storage = JSON.parse(await readFile(
  `${process.env.HOME}/Library/Application Support/Trae CN/User/globalStorage/storage.json`, 'utf8'))
const raw = JSON.parse(decrypt(storage['iCubeAuthInfo://icube.cloudide']))
const product = JSON.parse(await readFile('/Applications/Trae CN.app/Contents/Resources/app/product.json', 'utf8'))
const dcKey = Object.keys(storage).find(key => key.startsWith('iCubeAuthInfo://icube-dc:'))
const identity = {
  edition: 'cn', machineId: storage['telemetry.machineId'],
  deviceId: dcKey.slice('iCubeAuthInfo://icube-dc:'.length),
  appVersion: product.appVersion, buildVersion: storage['iCubeLastVersion'],
  osVersion: 'macOS probe', platform: 'darwin',
}
const credential = {
  accessToken: raw.token, refreshToken: raw.refreshToken, userId: raw.userId,
  host: raw.host, userRegion: raw.userRegion, edition: 'cn',
}

const base = REGION_GATEWAYS.cn.chat
const headers = { ...buildTraeCnHeaders(credential, identity), Accept: 'application/json' }

const normalise = value => String(value ?? '').trim().toLowerCase()
const isTarget = value => TARGETS.some(t => normalise(t) === normalise(value))

console.log(`wire roster: ${TRAE_CHANNEL_PRIORITY.cn.join(', ')}\n`)

const found = new Map() // normalised config_name -> { configName, name, functions: [] }

for (const fn of TRAE_CHANNEL_PRIORITY.cn) {
  let list
  try {
    const response = await fetch(traeEndpoint(base, TRAE_SOLO_MODELS_PATH), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        function: fn, config_names: null, need_prompt: false,
        current_config_info: null, poly_prompt: true, mode_type: null, agent_type: null,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const document = await response.json()
    list = Array.isArray(document['config_info_list']) ? document['config_info_list'] : []
  } catch (error) {
    console.log(`  ${fn.padEnd(20)} FAILED  ${String(error).slice(0, 80)}`)
    continue
  }
  console.log(`  ${fn.padEnd(20)} ${list.length} rows`)
  for (const row of list) {
    const configName = row['config_name'] ?? row['name']
    if (!isTarget(configName) && !isTarget(row['name'])) continue
    const key = normalise(configName)
    const entry = found.get(key) ?? { configName, name: row['name'], functions: [] }
    entry.functions.push(fn)
    entry.usage = row['usage'] ?? ''
    entry.invisible = row['invisible'] ?? false
    found.set(key, entry)
  }
}

console.log('\n=== TARGETS IN THE WIRE ROSTER ===')
if (found.size === 0) console.log('  (none of the target ids appear in ANY chat function roster)')
for (const entry of found.values()) {
  console.log(`  ${entry.configName}`)
  console.log(`    display name : ${entry.name}`)
  console.log(`    usage        : ${entry.usage || '(none)'}   invisible: ${entry.invisible}`)
  console.log(`    listed by    : ${entry.functions.join(', ')}`)
}

// The remote directory: where the merge skeleton comes from.
console.log('\n=== TARGETS IN THE REMOTE DIRECTORY ===')
try {
  const { TraeSoloRemoteCatalogClient } = mod
  const remote = await new TraeSoloRemoteCatalogClient({
    credential: async () => credential, identity: async () => identity,
  }).fetchModels()
  const hits = remote.filter(m => isTarget(m.id) || isTarget(m.name))
  if (hits.length === 0) console.log('  (none)')
  for (const m of hits) {
    console.log(`  id=${m.id}  name=${m.name}  function=${m.function ?? '(none)'}`)
  }
  console.log(`\n  remote directory total: ${remote.length} rows`)
} catch (error) {
  console.log(`  FAILED: ${String(error).slice(0, 160)}`)
}

// What the plugin would actually SEND for each target, after its own merge.
console.log('\n=== WHAT THE PLUGIN WOULD SEND (merged catalog) ===')
try {
  const { TraeSoloUpstreamClient, TraeSoloRemoteCatalogClient, mergeTraeModelSources, wireTargetsOf } = mod
  const upstream = new TraeSoloUpstreamClient({
    credential: async () => credential, identity: async () => identity,
  })
  const remote = await new TraeSoloRemoteCatalogClient({
    credential: async () => credential, identity: async () => identity,
  }).fetchModels()
  const wire = await upstream.fetchModels()
  const merged = mergeTraeModelSources(remote, wire)
  const targets = wireTargetsOf(merged)
  for (const t of TARGETS) {
    const key = normalise(t)
    const hit = merged.find(m => normalise(m.id) === key || normalise(m.name) === key)
    if (hit === undefined) { console.log(`  ${t}: NOT IN CATALOG`); continue }
    const resolved = targets.byId.get(hit.id) ?? targets.byName.get(hit.name.trim().toLowerCase())
    console.log(`  ${t}:`)
    console.log(`    catalog id        : ${hit.id}`)
    console.log(`    catalog name      : ${hit.name}`)
    console.log(`    wireConfigName    : ${hit.wireConfigName ?? '(none)'}`)
    console.log(`    wireFunction      : ${hit.wireFunction ?? '(none → default solo_work_lite)'}`)
    console.log(`    resolved target   : config_name=${resolved?.configName ?? '(none)'} function=${resolved?.function ?? '(default)'}`)
  }
} catch (error) {
  console.log(`  FAILED: ${String(error).slice(0, 160)}`)
}
