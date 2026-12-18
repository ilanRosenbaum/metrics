//Imports
import {execFile} from "node:child_process"
import fs from "fs/promises"
import linguist from "linguist-js"
import os from "os"
import paths from "path"
import {promisify} from "node:util"
import { Analyzer } from "./analyzer.mjs"

const exec = promisify(execFile)

/**Indepth analyzer */
export class IndepthAnalyzer extends Analyzer {
  /**Constructor */
  constructor() {
    super(...arguments)
    this.manual = {repositories: []}
    Object.assign(this.results, {verified: {signature: 0}})
  }

  /**Run analyzer */
  run({repositories}) {
    this.manual.repositories = repositories.filter(repo => typeof repo === "string")
    const explicit = new Set(this.manual.repositories.map(repo => this.parse(repo).repo.toLowerCase()))
    const selected = repositories.filter(repo => typeof repo === "string" || !explicit.has(this.parse(repo).repo.toLowerCase()))
    return super.run(async () => {
      await this.gpgarmor()
      for (const repository of selected) {
        if (this.results.partial.global)
          break
        if (this.ignore(repository))
          continue
        if (await this.clone(repository)) {
          const {path, ref} = this.parse(repository)
          try {
            await this.analyze(path, {ref})
          }
          finally {
            await this.clean(path)
          }
        }
      }
    })
  }

  /**Whether to skip a repository or not (bypass filter if repository was manually specified)*/
  ignore(repository) {
    if (this.manual.repositories.includes(repository)) {
      this.debug(`${repository} has been specified manually, not skipping`)
      return false
    }
    return super.ignore(repository)
  }

  /**Populate gpg keys */
  async gpgarmor() {
    //Fetch gpg keys (web-flow is GitHub's public key when making changes from web ui)
    try {
      this.debug("fetching gpg keys")
      for (const username of [this.login, "web-flow"]) {
        const {data: keys} = await this.rest.users.listGpgKeysForUser({username})
        this.gpg.push(...keys.map(({key_id: id, raw_key: pub, emails}) => ({id, pub, emails})))
        if (username === this.login) {
          for (const {email} of this.gpg.flatMap(({emails}) => emails)) {
            this.debug(`auto-adding ${email} to commits_authoring (fetched from gpg)`)
            this.authoring.push(email)
          }
        }
      }
      this.debug(`fetched ${this.gpg.length} gpg keys`)
    }
    catch (error) {
      this.debug(`an error occurred while fetching gpg keys (${error})`)
    }

    //Import gpg keys
    for (const {id, pub} of this.gpg) {
      const path = paths.join(os.tmpdir(), `${this.uid}.${id}.gpg`)
      try {
        this.debug(`saving gpg ${id} to ${path}`)
        await fs.writeFile(path, pub)
        await this.shell.run(`gpg ${path}`)
        if (process.env.GITHUB_ACTIONS) {
          this.debug(`importing gpg ${id}`)
          await this.shell.run(`gpg --import ${path}`)
        }
        else {
          this.debug("skipping import of gpg keys as we are not in GitHub Actions environment")
        }
      }
      catch (error) {
        this.debug(`an error occurred while importing gpg ${id}, skipping...`)
      }
      finally {
        this.debug(`cleaning ${path}`)
        await fs.rm(path, {recursive: true, force: true}).catch(error => this.debug(`failed to clean ${path} (${error})`))
      }
    }
  }

  /**Filter related commits in repository */
  async filter(path, {ref}) {
    const commits = new Set()
    try {
      this.debug(`filtering commits authored by ${this.login} in ${path}`)
      for (const author of this.authoring) {
        //Search by --author
        {
          const output = await this.shell.run(`git log --author='${author}' --pretty=format:"%H" --regexp-ignore-case --no-merges`, {cwd: path, env: {LANG: "en_GB"}}, {log: false, debug: false, prefixed: false})
          const hashes = output.split("\n").map(line => line.trim()).filter(line => this.markers.hash.test(line))
          hashes.forEach(hash => commits.add(hash))
          this.debug(`found ${hashes.length} for ${author} (using --author)`)
        }
        //Search by --grep
        {
          const output = await this.shell.run(`git log --grep='${author}' --pretty=format:"%H"  --regexp-ignore-case --no-merges`, {cwd: path, env: {LANG: "en_GB"}}, {log: false, debug: false, prefixed: false})
          const hashes = output.split("\n").map(line => line.trim()).filter(line => this.markers.hash.test(line))
          hashes.forEach(hash => commits.add(hash))
          this.debug(`found ${hashes.length} for ${author} (using --grep)`)
        }
      }
      //Apply ref range if specified
      if (ref) {
        this.debug(`filtering commits referenced by ${ref} in ${path}`)
        const output = await this.shell.run(`git rev-list --boundary ${ref}`, {cwd: path, env: {LANG: "en_GB"}}, {log: false, debug: false, prefixed: false})
        const hashes = output.split("\n").map(line => line.trim()).filter(line => this.markers.hash.test(line))
        commits.forEach(commit => !hashes.includes(commit) ? commits.delete(commit) : null)
      }
      this.debug(`found ${commits.size} unique commits authored by ${this.login} in ${path}`)
    }
    catch (error) {
      this.debug(`an error occurred during filtering of commits authored by ${this.login} in ${path} (${error})`)
    }
    return [...commits]
  }

  /**Filter commits in repository */
  async commits(path, {ref}) {
    const shas = await this.filter(path, {ref})
    const commits = []
    for (const sha of shas) {
      try {
        commits.push({
          sha,
          name: await this.shell.run(`git log ${sha} --format="%s (authored by %an on %cI)" --max-count=1`, {cwd: path, env: {LANG: "en_GB"}}, {log: false, debug: false, prefixed: false}),
          verified: ("verified" in this.results) ? await this.shell.run(`git verify-commit ${sha}`, {cwd: path, env: {LANG: "en_GB"}}, {log: false, debug: false, prefixed: false}).then(() => true).catch(() => null) : null,
          editions: await this.editions(path, {sha}),
        })
      }
      catch (error) {
        this.debug(`skipping commit ${sha} (${error})`)
      }
    }
    return commits
  }

  /**Fetch commit patch and format it by files*/
  async editions(path, {sha}) {
    const editions = []
    let edition = null
    let cursor = 0
    await this.shell.spawn("git", ["log", sha, "--format=''", "--max-count=1", "--patch"], {cwd: path, env: {...this.gitEnvironment(), LANG: "en_GB"}}, {
      debug: false,
      stdout: line => {
        try {
          //Ignore empty lines or unneeded lines
          cursor++
          if ((!/^[-+]/.test(line)) || (!line.trim().length))
            return

          //File marker
          if (this.markers.file.test(line)) {
            edition = {
              path: `${path}/${line.match(this.markers.file)?.groups?.file.replace(/\t$/, "")}`.replace(/\\/g, "/"),
              added: {lines: 0, bytes: 0},
              deleted: {lines: 0, bytes: 0},
            }
            editions.push(edition)
            return
          }

          //Line markers
          if ((edition) && (this.markers.line.test(line))) {
            const {op = "+", content = ""} = line.match(this.markers.line)?.groups ?? {}
            const size = Buffer.byteLength(content, "utf-8")
            edition[{"+": "added", "-": "deleted"}[op]].bytes += size
            edition[{"+": "added", "-": "deleted"}[op]].lines++
            return
          }
        }
        catch (error) {
          this.debug(`skipping line ${sha}#${cursor} (${error})`)
        }
      },
    })
    return editions
  }

  /**Analyze a repository */
  async analyze(path, {ref} = {}) {
    const commits = await this.commits(path, {ref})
    return super.analyze(path, {commits})
  }

  /**Run linguist against a commit and compute edited lines and bytes*/
  async linguist(path, {commit, cache}) {
    const result = {total: 0, files: 0, missed: {lines: 0, bytes: 0}, lines: {}, stats: {}}
    const edited = new Set()
    const changed = commit.editions.filter(edition => !(edition.path in cache.files))
    if (changed.length) {
      this.debug(`running linguist on ${changed.length} uncached file edits at ${commit.sha}`)
      const {files: {results: files}, languages: {results: languages}} = await this.classify(path, commit.sha, changed)
      Object.assign(cache.files, files)
      Object.assign(cache.languages, languages)
    }
    for (const edition of commit.editions) {
      edited.add(edition.path)

      if (!(edition.path in cache.files))
        cache.files[edition.path] = "<unknown>"

      //Aggregate statistics
      const language = cache.files[edition.path]
      edition.language = language
      result.total += edition.added.bytes
      if (language === "<unknown>") {
        result.missed.lines += edition.added.lines
        result.missed.bytes += edition.added.bytes
      }
      else {
        result.lines[language] = (result.lines[language] ?? 0) + edition.added.lines
        result.stats[language] = (result.stats[language] ?? 0) + edition.added.bytes
      }
    }
    result.files = edited.size
    return result
  }

  /**Classify changed blobs in an isolated worktree, preserving historical Linguist rules. */
  async classify(root, sha, editions) {
    const changed = new Set()
    const wanted = new Set()
    for (const edition of editions) {
      const file = paths.relative(root, edition.path)
      if (!file || file === ".." || file.startsWith(`..${paths.sep}`) || paths.isAbsolute(file))
        continue
      changed.add(file)
      wanted.add(file)
      for (let dir = paths.dirname(file);; dir = paths.dirname(dir)) {
        wanted.add(paths.join(dir, ".gitattributes"))
        wanted.add(paths.join(dir, ".gitignore"))
        if (dir === ".")
          break
      }
    }
    const temp = await fs.mkdtemp(paths.join(os.tmpdir(), "metrics-linguist-"))
    try {
      const worktree = paths.join(temp, "files")
      await fs.mkdir(worktree)
      const env = {...this.gitEnvironment(), GIT_INDEX_FILE: paths.join(temp, "index"), GIT_WORK_TREE: worktree}
      const git = args => exec("git", args, {cwd: root, env, timeout: 300 * 1000})
      await git(["read-tree", sha])
      const candidates = [...wanted]
      for (let i = 0; i < candidates.length; i += 100) {
        const batch = candidates.slice(i, i + 100)
        const {stdout} = await git(["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...batch])
        const regular = stdout.split("\0").filter(entry => /^100(?:644|755) /.test(entry))
          .map(entry => entry.slice(entry.indexOf("\t") + 1)).filter(file => wanted.has(file))
        if (regular.length)
          await git(["checkout-index", "--ignore-skip-worktree-bits", "--prefix", `${worktree}/`, "--", ...regular])
      }
      const result = await linguist(worktree, {offline: true})
      result.files.results = Object.fromEntries(Object.entries(result.files.results)
        .map(([file, language]) => [paths.relative(worktree, file), language])
        .filter(([file]) => changed.has(file)).map(([file, language]) => [paths.join(root, file).replace(/\\/g, "/"), language]))
      return result
    }
    finally {
      await fs.rm(temp, {recursive: true, force: true})
    }
  }
}
