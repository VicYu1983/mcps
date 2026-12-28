import { assert, run, test } from './helpers.js'
import { classify, DISCOVERY_QUERIES, evaluate, MAX_ASSET_BYTES, precheck, rankShortlist, type RepoSummary, type ReleaseInfo } from '../automation/policy.mjs'

function repo(name: string, description: string, overrides: Partial<RepoSummary> = {}): RepoSummary {
  return { fullName: 'example/' + name, name, htmlUrl: 'https://github.com/example/' + name,
    description, stars: 100, license: 'MIT', topics: [], archived: false, fork: false,
    pushedAt: '2026-12-28T00:00:00Z', language: 'Rust', ...overrides }
}
const release: ReleaseInfo = { tag: 'v1', publishedAt: null, assets: [{ name: 'tool-windows-amd64.zip', size: 64, url: 'https://github.com/example/tool/releases/download/v1/tool-windows-amd64.zip' }] }

test('targeted query families have lower star thresholds, preserve maintenance filters and fit anonymous search quota', () => {
  assert.equal(DISCOVERY_QUERIES.length, 9)
  assert.equal(new Set(DISCOVERY_QUERIES.map(q => q.id)).size, 9)
  for (const q of DISCOVERY_QUERIES) {
    assert.match(q.q, /stars:>=100/)
    assert.match(q.q, /archived:false fork:false/)
    assert.match(q.q, /pushed:>/)
  }
})
test('classify general work capability without opening security gates', () => {
  for (const [desc, category] of [['PDF text extraction CLI','document'], ['OCR CLI','document'], ['xlsx spreadsheet CLI','spreadsheet'], ['JSON schema CLI','validation'], ['file diff CLI','diff'], ['duplicate files CLI','file-analysis'], ['checksum CLI','hash']] as const) {
    assert.equal(classify(desc)?.id, category)
    assert.equal(evaluate(repo('tool',desc), release).decision, 'accepted')
  }
  for (const [desc, license] of [['PDF CLI API key','MIT'], ['OCR CLI cloud','MIT'], ['PDF interactive editor','MIT'], ['PDF CLI','GPL-3.0'], ['diff SDK','MIT'], ['PDF agentic OCR','MIT'], ['schema CLI deploy migrations','MIT'], ['OCR with VLM','MIT']] as const) {
    assert.ok(precheck(repo('tool',desc,{license})).length)
  }
  assert.ok(precheck(repo('tool','OCR CLI',{archived:true})).length)
  assert.ok(precheck(repo('tool','OCR CLI',{fork:true})).length)
})
test('candidate ranking gives document and spreadsheet priority but covers distinct categories', () => {
  const items = [repo('large-hash','checksum CLI',{stars:99_999}),repo('pdf-low','PDF CLI',{stars:101}),repo('xlsx','spreadsheet CLI',{stars:150}),repo('pdf-high','PDF CLI',{stars:500})]
  assert.deepEqual(rankShortlist(items).map(r=>r.name),['pdf-high','xlsx','large-hash','pdf-low'])
})
test('asset size is screened during discovery and nonportable or wrong architecture remains rejected', () => {
  const withAsset = (name: string,size: number): ReleaseInfo => ({...release,assets:[{...release.assets[0]!,name,size}]})
  assert.equal(evaluate(repo('tool','PDF CLI'),withAsset('tool-windows-amd64.exe',MAX_ASSET_BYTES)).decision,'accepted')
  assert.equal(evaluate(repo('tool','PDF CLI'),withAsset('tool-win32-x64.zip',128)).decision,'accepted')
  for (const [name,size] of [['tool-windows-amd64.exe',MAX_ASSET_BYTES+1],['tool-windows-amd64.msi',128],['tool-windows-arm64.exe',128],['tool-linux-amd64.zip',128],['tool-darwin-x64.tar.gz',128]] as const) {
    assert.equal(evaluate(repo('tool','PDF CLI'),withAsset(name,size)).decision,'rejected')
  }
})
await run()
