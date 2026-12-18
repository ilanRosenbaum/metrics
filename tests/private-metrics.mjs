import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {fileURLToPath, pathToFileURL} from "node:url"
import {spawn} from "../source/app/metrics/utils.mjs"
import base from "../source/plugins/base/index.mjs"
import calendar from "../source/plugins/calendar/index.mjs"
import isocalendar from "../source/plugins/isocalendar/index.mjs"
import languages from "../source/plugins/languages/index.mjs"
import {IndepthAnalyzer} from "../source/plugins/languages/analyzer/indepth.mjs"

const login = "alice"
const repo = (owner, name, language, size, isPrivate = false, isFork = false) => ({
  owner: {login: owner}, name, isPrivate, isFork, languages: {edges: [{size, node: {name: language}}]},
})

test("private repository pages reach the language totals without duplicates or excluded repos", async () => {
  const owned = [repo(login, "public", "JavaScript", 20), repo(login, "private", "Ruby", 30, true), repo(login, "other", "JavaScript", 10)]
  const contributed = [
    repo("Work", "app", "Go", 50, true),
    repo("ALICE", "PRIVATE", "Ruby", 30, true),
    repo("Work", "skipped", "Python", 100, true),
    repo("Work", "fork", "Shell", 100, true, true),
  ]
  const data = {base: {}}
  const imports = {
    fs,
    __module: url => fileURLToPath(new URL(".", url)),
    filters: {repo: ({name}, skipped) => !skipped.includes(name), text: () => true},
    metadata: {plugins: {
      base: {inputs: () => ({"repositories.affiliations": ["owner"], "repositories.batch": 2, "repositories.skipped": ["skipped"]})},
      languages: {enabled: () => true, inputs: () => ({aliases: "", colors: "", ignored: [], skipped: [], details: [], threshold: "0%", sections: ["most-used"]})},
    }},
    format: {error: error => error},
  }
  const queries = {base: {
    user: () => "user",
    "user.x": () => "user.x",
    repositories: options => options,
  }}
  const rest = {
    packages: {listPackagesForUser: async () => ({data: []})},
    search: {commits: async () => ({data: {total_count: 10}})},
  }
  let timedOut = false
  const graphql = async request => {
    if (request === "user")
      return {user: {login}}
    if (request === "user.x")
      return {user: {packages: {totalCount: 0}}}
    const {type, after, repositories: batch, affiliations} = request
    if (type === "repositories") {
      assert.match(affiliations, /, affiliations: \[OWNER\]/)
      if (!timedOut) {
        assert.equal(batch, 2)
        timedOut = true
        throw new Error("mocked GitHub timeout")
      }
    }
    const repos = type === "repositories" ? owned : contributed
    const start = Number(after.match(/"(\d+)"/)?.[1] ?? 0)
    const end = start + batch
    return {user: {[type]: {nodes: repos.slice(start, end), pageInfo: {hasNextPage: end < repos.length, endCursor: `${end}`}}}}
  }
  await base({login, graphql, rest, data, q: {}, queries, imports}, {authenticated: "Alice", settings: {repositories: 4, plugins: {base: {parts: []}}}})
  assert.deepEqual(data.user.repositories.nodes, owned)
  assert.deepEqual(data.user.repositoriesContributedTo.nodes, contributed)

  const result = await languages({login, data, imports, q: {languages: true}, rest, account: "user"}, {enabled: true})
  assert.deepEqual(result.stats, {JavaScript: 30, Ruby: 30, Go: 50})
  assert.equal(result.total, 110)
  assert.equal(result.unique, 3)

  const singleData = {...data, user: {...data.user, repositories: {nodes: [owned[1]]}}}
  const single = await languages({login, data: singleData, imports, q: {languages: true, repo: "private"}, rest, account: "user"}, {enabled: true})
  assert.deepEqual(single.stats, {Ruby: 30})
})

test("in-depth analysis processes an explicitly listed private repository only once", async () => {
  const analyzer = new IndepthAnalyzer(login, {})
  analyzer.gpgarmor = async () => {}
  const cloned = []
  analyzer.clone = async repository => (cloned.push(repository), false)
  const privateRepo = repo("Work", "app", "Go", 50, true)
  const publicRepo = repo(login, "public", "JavaScript", 20)
  await analyzer.run({repositories: [privateRepo, publicRepo, "work/APP"]})
  assert.deepEqual(cloned, [publicRepo, "work/APP"])
})

test("in-depth Linguist fetches historical changed blobs but leaves unrelated blobs remote", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "metrics-linguist-test-"))
  try {
    const source = `${temp}/source`
    const root = `${temp}/clone`
    const git = (cwd, ...args) => execFileSync("git", args, {cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim()
    await fs.mkdir(`${source}/nested folder`, {recursive: true})
    git(source, "init", "-b", "main")
    git(source, "config", "uploadpack.allowFilter", "true")
    await fs.writeFile(`${source}/nested folder/unrelated.rb`, "puts 'hello'\n")
    await fs.writeFile(`${source}/.gitattributes`, "*.custom linguist-language=Python\n")
    git(source, "add", ".")
    git(source, "-c", "user.name=Other", "-c", "user.email=other@example.test", "commit", "-m", "Repository setup")
    await fs.writeFile(`${source}/nested folder/changed.custom`, "print('hello')\n")
    git(source, "add", ".")
    git(source, "-c", "user.name=Alice", "-c", "user.email=alice@example.test", "commit", "-m", "Historical files")
    const historical = git(source, "rev-parse", "HEAD")
    const unrelatedBlob = git(source, "rev-parse", "HEAD:nested folder/unrelated.rb")
    await fs.writeFile(`${source}/.gitattributes`, "*.custom linguist-language=Ruby\n")
    git(source, "-c", "user.name=Alice", "-c", "user.email=alice@example.test", "commit", "-am", "Change language rules")
    git(temp, "clone", "--single-branch", "--filter=blob:none", "--no-checkout", `${pathToFileURL(source)}`, root)

    const changed = `${root}/nested folder/changed.custom`
    const unrelated = `${root}/nested folder/unrelated.rb`
    const cache = {files: {}, languages: {}}
    const analyzer = new IndepthAnalyzer(login, {shell: {spawn}})
    const editions = await analyzer.editions(root, {sha: historical})
    const edition = editions.find(edition => edition.path === changed)
    assert.deepEqual(edition?.added, {bytes: 14, lines: 1})
    const result = await analyzer.linguist(root, {commit: {sha: historical, editions: [edition]}, cache})
    assert.deepEqual(result.stats, {Python: 14})
    assert.equal(cache.files[unrelated], undefined)
    assert.ok(git(root, "rev-list", "--objects", "--all", "--missing=print").split("\n").includes(`?${unrelatedBlob}`))
    assert.deepEqual(await fs.readdir(root), [".git"])
  }
  finally {
    await fs.rm(temp, {recursive: true, force: true})
  }
})

test("contribution graphs keep GitHub's private counts on today and December 31", async t => {
  t.mock.timers.enable({apis: ["Date"], now: new Date("2026-01-03T19:00:00Z")})
  const privateDays = [
    {date: "2025-12-31", contributionCount: 2, color: "#40c463"},
    {date: "2026-01-03", contributionCount: 5, color: "#216e39"},
  ]
  const graphql = async ({from, to}) => ({user: {calendar: {contributionCalendar: {weeks: [{
    contributionDays: privateDays.filter(({date}) => from.slice(0, 10) <= date && date <= to.slice(0, 10)),
  }]}}}})
  const query = args => args
  const context = {
    login, graphql, q: {calendar: true, isocalendar: true}, data: {user: {createdAt: "2025-05-01T00:00:00Z"}},
    queries: {calendar: {default: query}, isocalendar: {calendar: query}},
    imports: {metadata: {plugins: {
      calendar: {enabled: () => true, inputs: () => ({limit: 2})},
      isocalendar: {enabled: () => true, inputs: () => ({duration: "half-year"})},
    }}, format: {error: error => error}},
  }
  const yearly = await calendar(context)
  assert.deepEqual(yearly.years.flatMap(({weeks}) => weeks.flatMap(({contributionDays}) => contributionDays)), [...privateDays].reverse())
  const iso = await isocalendar(context)
  assert.equal(iso.max, 5)
  assert.match(iso.svg, /#216e39/)
})