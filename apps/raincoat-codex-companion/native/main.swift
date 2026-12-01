import AppKit
import SwiftUI
import UserNotifications
import ServiceManagement

struct Job: Identifiable, Decodable {
    let id: String
    let title: String?
    let thread: String
    let cwd: String
    let status: String
    let due_at: String
    let last_run_at: String?
    let completed_at: String?
    let log: String?
    let detail: String?
    let subscription_id: String?
    let agent: String?
    init(id: String, title: String?, thread: String, cwd: String, status: String, due_at: String, last_run_at: String?, completed_at: String?, log: String?, detail: String?, subscription_id: String?, agent: String?) {
        self.id = id; self.title = title; self.thread = thread; self.cwd = cwd; self.status = status; self.due_at = due_at
        self.last_run_at = last_run_at; self.completed_at = completed_at; self.log = log; self.detail = detail
        self.subscription_id = subscription_id; self.agent = agent
    }
    func legacyMini() -> Job {
        Job(id: id, title: title, thread: thread, cwd: cwd, status: status, due_at: due_at, last_run_at: last_run_at,
            completed_at: completed_at, log: log, detail: detail, subscription_id: "minimax", agent: agent ?? "dsh")
    }
    var label: String {
        ["observing":"待命", "waiting":"等待额度", "queued":"等待执行", "running":"正在续跑", "finished":"续跑结束", "needs_attention":"需要处理", "cancelled":"已取消", "superseded":"已跳过", "dismissed":"已忽略"][status] ?? status
    }
    var active: Bool { ["waiting", "queued", "running"].contains(status) }
}
struct WindowUsage: Decodable { let usedPercent: Double; let resetsAt: Double? }
struct Usage: Decodable { let allowed: Bool?; let primary: WindowUsage?; let secondary: WindowUsage? }
struct QuotaBucket: Decodable {
    let remaining_fraction: Double?
    let remaining_amount: Double?
    let reset_time: String?
    let disabled: Bool?
}
struct AntigravityOpen: Decodable { let executable: String; let cwd: String; let conversation_id: String }
struct SubscriptionState: Decodable {
    let id: String
    let name: String
    let quota_source: String
    let region: String?
    let credential_status: String?
    let monitor_enabled: Bool?
    let auto_resume: Bool?
    let weekly_reserve_percent: Int?
    let usage: Usage?
    let last_poll_at: String?
    let last_error: String?
    let quota_buckets: [String: QuotaBucket]?
    let agy_path: String?
    let connected: Bool?
}
struct AgentInfo: Identifiable, Decodable {
    let id: String
    let name: String
    let installed: Bool
    let access_mode: String
    let endpoint: String?
    let auth_mode: String?
    let detected_subscription: String?
    let override: String?
    let subscription_id: String?
    let note: String?
    var host: String? { endpoint.flatMap { URL(string: $0.contains("://") ? $0 : "https://\($0)")?.host } }
}
struct Warmup: Decodable { let enabled: Bool; let time: String; let cwd: String?; let weekdays_only: Bool?; let targets: [String]?; let detail: String?; let results: [String: String]? }
struct Snapshot: Decodable {
    var schema_version: Int?
    var jobs: [Job] = []
    var credential_source: String?
    var credential_configured: Bool?
    var auto_resume: Bool?
    var last_command_error: String?
    var monitor_enabled: Bool?
    var notifications: Bool?
    var usage: Usage?
    var warmup: Warmup?
    var last_poll_at: String?
    var service_heartbeat: String?
    var last_error: String?
    var backend_version: String?
    var subscriptions: [String: SubscriptionState] = [:]
    var agents: [AgentInfo] = []
    var agent_overrides: [String: String] = [:]
    private enum CodingKeys: String, CodingKey { case schema_version, jobs, credential_source, credential_configured, auto_resume, last_command_error, monitor_enabled, notifications, usage, warmup, last_poll_at, service_heartbeat, last_error, backend_version, subscriptions, agents, agent_overrides }
    init() {}
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schema_version = try values.decodeIfPresent(Int.self, forKey: .schema_version)
        jobs = try values.decodeIfPresent([Job].self, forKey: .jobs) ?? []
        credential_source = try values.decodeIfPresent(String.self, forKey: .credential_source)
        credential_configured = try values.decodeIfPresent(Bool.self, forKey: .credential_configured)
        auto_resume = try values.decodeIfPresent(Bool.self, forKey: .auto_resume)
        last_command_error = try values.decodeIfPresent(String.self, forKey: .last_command_error)
        monitor_enabled = try values.decodeIfPresent(Bool.self, forKey: .monitor_enabled)
        notifications = try values.decodeIfPresent(Bool.self, forKey: .notifications)
        usage = try values.decodeIfPresent(Usage.self, forKey: .usage)
        warmup = try values.decodeIfPresent(Warmup.self, forKey: .warmup)
        last_poll_at = try values.decodeIfPresent(String.self, forKey: .last_poll_at)
        service_heartbeat = try values.decodeIfPresent(String.self, forKey: .service_heartbeat)
        last_error = try values.decodeIfPresent(String.self, forKey: .last_error)
        backend_version = try values.decodeIfPresent(String.self, forKey: .backend_version)
        subscriptions = try values.decodeIfPresent([String: SubscriptionState].self, forKey: .subscriptions) ?? [:]
        agents = try values.decodeIfPresent([AgentInfo].self, forKey: .agents) ?? []
        agent_overrides = try values.decodeIfPresent([String: String].self, forKey: .agent_overrides) ?? [:]
    }
}
func timestamp(_ value: String?) -> Date? {
    guard let value else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
}
func timeLabel(_ value: String?, now: Date = Date()) -> String {
    guard let date = timestamp(value) else { return "尚无记录" }
    if Calendar.current.isDate(date, inSameDayAs: now) { return "今天 " + date.formatted(date: .omitted, time: .shortened) }
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "MM/dd HH:mm"
    return formatter.string(from: date)
}
func jobSortDate(_ job: Job) -> Date { timestamp(job.last_run_at ?? job.completed_at ?? job.due_at) ?? .distantPast }
func isRecentAttention(_ job: Job, now: Date = Date()) -> Bool {
    guard let date = timestamp(job.last_run_at ?? job.completed_at ?? job.due_at) else { return false }
    return job.status == "needs_attention" && date >= now.addingTimeInterval(-7 * 24 * 60 * 60)
}
func activeJobs(_ jobs: [Job], now: Date = Date()) -> [Job] {
    jobs.filter { ["waiting", "queued", "running"].contains($0.status) || isRecentAttention($0, now: now) }
        .sorted { lhs, rhs in
            if lhs.active != rhs.active { return lhs.active }
            return jobSortDate(lhs) > jobSortDate(rhs)
        }
}
func historicalJobs(_ jobs: [Job], now: Date = Date()) -> [Job] {
    jobs.filter { ["finished", "cancelled", "superseded"].contains($0.status) || ($0.status == "needs_attention" && !isRecentAttention($0, now: now)) }
        .sorted { jobSortDate($0) > jobSortDate($1) }
}

@MainActor final class Model: ObservableObject {
    @Published var snapshot = Snapshot()
    @Published var miniSnapshot = Snapshot()
    @Published var miniAPIKey = ""
    @Published var miniRegion = "cn"
    @Published var miniKeySaved = false
    @Published var miniAccountMessage = ""
    @Published var antigravityMessage = ""
    @Published var error = ""
    @Published var busy = false
    @Published var python: String
    @Published var codex: String
    @Published var warmupEnabled = false
    @Published var warmupTime = Calendar.current.date(from: DateComponents(hour: 8, minute: 0)) ?? Date()
    @Published var weekdays = true
    @Published var warmupTargets: Set<String> = ["gpt"]
    @Published var notificationEnabled = true
    @Published var loginEnabled = SMAppService.mainApp.status == .enabled
    private var previous: [String:String]?
    private var timer: Timer?
    private var settingsLoaded = false
    let support = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Codex Quota Companion")
    var legacy: Bool { (snapshot.schema_version ?? 0) < 2 }
    var backendNeedsUpgrade: Bool {
        guard let version = snapshot.backend_version else { return true }
        return version.compare("0.7.0", options: .numeric) == .orderedAscending || snapshot.subscriptions["antigravity"] == nil
    }
    var subscriptionIDs: [String] {
        let preferred = ["gpt", "minimax", "antigravity", "claude"]
        let extra = snapshot.subscriptions.keys.filter { !preferred.contains($0) && $0 != "third_party" }.sorted()
        return preferred + extra
    }
    var dashboardJobs: [Job] { snapshot.jobs }
    var serviceAlive: Bool {
        guard let date = timestamp(snapshot.service_heartbeat) else { return false }
        return Date().timeIntervalSince(date) < 180
    }
    init() {
        python = UserDefaults.standard.string(forKey: "python") ?? ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"].first(where: { FileManager.default.isExecutableFile(atPath: $0) }) ?? "/usr/bin/python3"
        let nodeRoot = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".nvm/versions/node")
        let nodes = ((try? FileManager.default.contentsOfDirectory(atPath: nodeRoot.path)) ?? []).sorted { $0.localizedStandardCompare($1) == .orderedDescending }.map { nodeRoot.appendingPathComponent($0 + "/bin/codex").path }
        codex = UserDefaults.standard.string(forKey: "codex") ?? (["/opt/homebrew/bin/codex", "/usr/local/bin/codex"] + nodes + ["/Applications/ChatGPT.app/Contents/Resources/codex"]).first(where: { FileManager.default.isExecutableFile(atPath: $0) }) ?? ""
        if let data = try? Data(contentsOf: support.appendingPathComponent("minimax-account.json")),
           let account = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let region = account["region"] as? String, ["cn", "international"].contains(region) { miniRegion = region }
        miniKeySaved = MiniMaxKeychain.contains(miniRegion)
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in Task { @MainActor in self?.refresh() } }
    }
    func refresh() {
        let miniPath = support.appendingPathComponent("minimax-state.json")
        if let data = try? Data(contentsOf: miniPath), let mini = try? JSONDecoder().decode(Snapshot.self, from: data) {
            miniSnapshot = mini
        } else {
            miniSnapshot = Snapshot()
        }
        let path = support.appendingPathComponent("state.json")
        let state = (try? Data(contentsOf: path)).flatMap { try? JSONDecoder().decode(Snapshot.self, from: $0) } ?? Snapshot()
        var combined = state
        let stateIDs = Set(state.jobs.map(\.id))
        combined.jobs += miniSnapshot.jobs.filter { !stateIDs.contains($0.id) }.map { $0.legacyMini() }
        if let previous, notificationEnabled, state.notifications != false {
            for job in combined.jobs where previous[job.id] != job.status {
                if job.status == "waiting" && previous[job.id] == nil {
                    let name = URL(fileURLWithPath: job.cwd).lastPathComponent
                    let message = job.agent == "antigravity" ? "可手动打开原会话 \(name)" : "将等待额度恢复后续跑 \(name)"
                    notify("已发现额度中断", message)
                }
                if job.status == "running" { notify("开始自动续跑", URL(fileURLWithPath: job.cwd).lastPathComponent) }
                if job.status == "finished" { notify("续跑已结束", "请在原会话查看结果") }
                if job.status == "needs_attention" { notify("续跑需要处理", "请查看任务日志或原会话") }
            }
        }
        previous = Dictionary(combined.jobs.map { ($0.id, $0.status) }, uniquingKeysWith: { _, newer in newer })
        snapshot = combined
        if !settingsLoaded {
            if let warm = state.warmup {
                warmupEnabled = warm.enabled; weekdays = warm.weekdays_only ?? true
                warmupTargets = Set(warm.targets ?? ["gpt"])
                let parts = warm.time.split(separator: ":").compactMap { Int($0) }
                if parts.count == 2 { warmupTime = Calendar.current.date(from: DateComponents(hour: parts[0], minute: parts[1])) ?? warmupTime }
            }
            notificationEnabled = state.notifications ?? true
            settingsLoaded = true
        }
    }
    func notify(_ title: String, _ body: String) {
        let content = UNMutableNotificationContent(); content.title = title; content.body = body; content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }
    func execute(_ arguments: [String], completion: (() -> Void)? = nil) {
        guard !busy else { return }
        let codexIndependent = ["refresh", "configure", "minimax-command", "minimax-install", "antigravity-setup", "antigravity-uninstall", "antigravity-open", "uninstall", "dismiss", "clear-history"].contains(arguments.first ?? "")
        guard FileManager.default.isExecutableFile(atPath: python), codexIndependent || FileManager.default.isExecutableFile(atPath: codex) else { error = "请在设置中选择可用的 Python 和 Codex CLI"; return }
        guard let script = Bundle.main.path(forResource: "quota_companion", ofType: "py") else { error = "应用缺少后台脚本，请重新构建"; return }
        busy = true; error = ""
        UserDefaults.standard.set(python, forKey: "python"); UserDefaults.standard.set(codex, forKey: "codex")
        let executable = python; let cli = codex
        DispatchQueue.global(qos: .utility).async {
            let process = Process(); process.executableURL = URL(fileURLWithPath: executable); process.arguments = [script] + arguments
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = (cli.isEmpty ? "" : URL(fileURLWithPath: cli).deletingLastPathComponent().path + ":") + "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            env["CODEX_QUOTA_CODEX"] = cli
            process.environment = env
            let pipe = Pipe(); process.standardOutput = pipe; process.standardError = pipe
            var failure = ""
            do {
                try process.run()
                let output = pipe.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                if process.terminationStatus != 0 { failure = String(data: output, encoding: .utf8) ?? "操作失败" }
            } catch { failure = error.localizedDescription }
            DispatchQueue.main.async {
                self.busy = false; self.error = failure; self.refresh()
                if failure.isEmpty { completion?() }
            }
        }
    }
    func selectMiniRegion(_ region: String) {
        miniRegion = region; miniAPIKey = ""; miniAccountMessage = ""
        miniKeySaved = MiniMaxKeychain.contains(region)
    }
    private func writeMiniAccount(enabled: Bool) throws {
        try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let data = try JSONSerialization.data(withJSONObject: ["region": miniRegion, "enabled": enabled,
            "credential_source": "app-keychain", "revision": UUID().uuidString], options: [.sortedKeys])
        let path = support.appendingPathComponent("minimax-account.json")
        try data.write(to: path, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path.path)
        miniSnapshot.usage = nil
    }
    func pasteMiniKey() {
        guard let value = APIKeyPaste.value(NSPasteboard.general.string(forType: .string)) else {
            error = "剪贴板中没有有效的 API Key，请先复制 Key"; return
        }
        miniAPIKey = value
        miniAccountMessage = "已粘贴，请点击保存 API Key"
        error = ""
    }
    func saveMiniKey() {
        let key = miniAPIKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty, key.count <= 4096, !key.contains(where: { $0.isWhitespace }) else {
            error = "请输入有效的 MiniMax Coding Plan API Key"; return
        }
        do {
            try MiniMaxKeychain.save(key, region: miniRegion)
            try writeMiniAccount(enabled: true)
            miniAPIKey = ""; miniKeySaved = true; error = ""
            miniAccountMessage = "API Key 已保存到 macOS 钥匙串"
            refreshSubscription("minimax")
        } catch { self.error = "保存失败：\(error.localizedDescription)" }
    }
    func removeMiniKey() {
        do {
            try writeMiniAccount(enabled: false)
            try MiniMaxKeychain.remove(miniRegion)
            miniAPIKey = ""; miniKeySaved = false; error = ""
            miniAccountMessage = "已删除该地区的 API Key，自动续跑将等待重新配置"
            refreshSubscription("minimax")
        } catch { self.error = "删除失败：\(error.localizedDescription)" }
    }
    func miniCommand(_ action: String, _ job: String? = nil) {
        var args = ["minimax-command", action]
        if let job { args += ["--job-id", job] }
        execute(args)
    }
    func configure(subscription: String, option: String, value: String) {
        execute(["configure", "--subscription", subscription, option, value])
    }
    func configureAutoResume(subscription: String, enabled: Bool) {
        let value = enabled ? "on" : "off"
        if subscription == "antigravity" {
            execute(["configure", "--subscription", subscription, "--monitor", value])
            return
        }
        execute(["configure", "--subscription", subscription, "--monitor", value]) {
            self.execute(["configure", "--subscription", subscription, "--auto-resume", value])
        }
    }
    func refreshSubscription(_ id: String) { execute(["refresh", "--subscription", id]) }
    func setAntigravityConnection(_ connect: Bool) {
        antigravityMessage = ""
        executeOutput([connect ? "antigravity-setup" : "antigravity-uninstall"]) { [weak self] output, failure in
            self?.antigravityMessage = (failure ?? output ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            self?.refresh()
        }
    }
    func configureAntigravityPath(_ path: String) { execute(["configure", "--subscription", "antigravity", "--agy-path", path]) }
    func chooseAntigravityPath() -> String? {
        let panel = NSOpenPanel(); panel.canChooseDirectories = false; panel.canChooseFiles = true; panel.allowsMultipleSelection = false; panel.title = "选择 Antigravity CLI"
        return panel.runModal() == .OK ? panel.url?.path : nil
    }
    func executeOutput(_ arguments: [String], completion: @escaping (String?, String?) -> Void) {
        guard !busy else { return }
        guard FileManager.default.isExecutableFile(atPath: python), let script = Bundle.main.path(forResource: "quota_companion", ofType: "py") else { completion(nil, "请先配置可用的 Python 和后台脚本"); return }
        busy = true
        let executable = python; let cli = codex
        DispatchQueue.global(qos: .utility).async {
            let process = Process(); process.executableURL = URL(fileURLWithPath: executable); process.arguments = [script] + arguments
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = (cli.isEmpty ? "" : URL(fileURLWithPath: cli).deletingLastPathComponent().path + ":") + "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            env["CODEX_QUOTA_CODEX"] = cli
            process.environment = env
            let pipe = Pipe(); process.standardOutput = pipe; process.standardError = pipe
            do {
                try process.run()
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                let output = String(decoding: data, as: UTF8.self)
                let success = process.terminationStatus == 0
                DispatchQueue.main.async { self.busy = false; completion(success ? output : nil, success ? nil : output) }
            } catch {
                DispatchQueue.main.async { self.busy = false; completion(nil, error.localizedDescription) }
            }
        }
    }
    func setAgentOverride(_ id: String, _ value: String) {
        execute(["configure", "--agent-override", "\(id)=\(value)"])
    }
    func subscription(_ id: String) -> SubscriptionState? { snapshot.subscriptions[id] }
    func jobs(for subscription: String) -> [Job] {
        let matching = dashboardJobs.filter { job in
            if subscription == "claude" { return job.agent == "claude-code" || job.subscription_id == "claude" }
            return (job.subscription_id ?? (job.agent == "dsh" || job.agent == "minimax-code" ? "minimax" : "gpt")) == subscription
        }
        return matching
    }
    func openJob(_ job: Job) {
        let agent = job.agent ?? "codex"
        if agent == "antigravity" {
            executeOutput(["antigravity-open", job.id]) { [weak self] output, failure in
                guard let self else { return }
                guard let output, let data = output.data(using: .utf8), let payload = try? JSONDecoder().decode(AntigravityOpen.self, from: data) else { self.error = failure ?? "无法打开 Antigravity 原会话"; return }
                guard FileManager.default.isExecutableFile(atPath: payload.executable), FileManager.default.fileExists(atPath: payload.cwd), Self.safeConversationID(payload.conversation_id), payload.conversation_id == job.thread else { self.error = "后台返回的 Antigravity 会话信息无效"; return }
                let command = "cd -- \(Self.shellQuote(payload.cwd)) && \(Self.shellQuote(payload.executable)) --conversation \(Self.shellQuote(payload.conversation_id))"
                let script = "tell application \"Terminal\" to do script " + Self.appleScriptQuote(command)
                let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript"); p.arguments = ["-e", script]
                do { try p.run(); DispatchQueue.global(qos: .utility).async { p.waitUntilExit(); if p.terminationStatus != 0 { Task { @MainActor in self.error = "无法打开 Terminal 中的 Antigravity 会话" } } } } catch { self.error = "无法打开 Antigravity：\(error.localizedDescription)" }
            }
            return
        }
        if agent == "codex" {
            if let url = URL(string: "codex://threads/\(job.thread)") { NSWorkspace.shared.open(url) }
            return
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        if agent == "minimax-code" {
            let app = ["com.minimax.code", "com.minimax.mini"].compactMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }.first
                ?? [URL(fileURLWithPath: "/Applications/MiniMax Code.app"), home.appendingPathComponent("Applications/MiniMax Code.app")].first { FileManager.default.fileExists(atPath: $0.path) }
            if let app { NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration()) { _, error in if let error { Task { @MainActor in self.error = "无法打开 MiniMax Code：\(error.localizedDescription)" } } } }
            else { openJobDirectory(job, missing: "未找到 MiniMax Code.app") }
            return
        }
        if agent == "dsh" {
            let app = [URL(fileURLWithPath: "/Applications/DeepSeek Harness.app"), home.appendingPathComponent("Applications/DeepSeek Harness.app")].first { FileManager.default.fileExists(atPath: $0.path) }
            if let app { NSWorkspace.shared.open(app) }
            else { openJobDirectory(job, missing: "未找到 DeepSeek Harness.app，已改为打开任务目录") }
            return
        }
        openJobDirectory(job, missing: "已打开任务所在目录")
    }
    nonisolated static func safeConversationID(_ value: String) -> Bool { !value.isEmpty && value.count <= 256 && value.allSatisfy { $0.isLetter || $0.isNumber || "._:-".contains($0) } }
    nonisolated static func shellQuote(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'" }
    private static func appleScriptQuote(_ value: String) -> String { "\"" + value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\"" }
    private func openJobDirectory(_ job: Job, missing: String) {
        let url = URL(fileURLWithPath: job.cwd)
        if FileManager.default.fileExists(atPath: url.path) { NSWorkspace.shared.open(url); error = missing }
        else { error = "\(missing)：任务目录也不存在（\(job.cwd)）" }
    }
    func installBackend() {
        execute(["install"]) {
            if self.notificationEnabled { self.setNotifications(true) }
        }
    }
    func saveWarmup() {
        let formatter = DateFormatter(); formatter.dateFormat = "HH:mm"
        if warmupEnabled && warmupTargets.isEmpty { error = "请至少选择一个预热模型"; return }
        var args = ["configure", "--warmup", warmupEnabled ? formatter.string(from: warmupTime) : "off", "--days", weekdays ? "weekdays" : "daily"]
        args += ["--warmup-targets", warmupTargets.sorted().joined(separator: ",")]
        execute(args)
    }
    func choose(_ binary: String) {
        let panel = NSOpenPanel(); panel.canChooseDirectories = false; panel.canChooseFiles = true; panel.allowsMultipleSelection = false
        panel.title = "选择 \(binary) 可执行文件"
        if panel.runModal() == .OK, let url = panel.url {
            if binary == "Python" { python = url.path } else if binary == "Codex" { codex = url.path }
        }
    }
    func setNotifications(_ value: Bool) {
        if value {
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { allowed, _ in
                Task { @MainActor in
                    if !allowed { self.error = "通知未获允许，可在 macOS 系统设置中开启" }
                }
            }
        }
        execute(["configure", "--notifications", value ? "on" : "off"])
    }
    func setLogin(_ value: Bool) {
        do {
            if value { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            loginEnabled = value
        } catch { self.error = "登录启动设置失败：\(error.localizedDescription)。请将应用放到固定位置后重试。" }
    }
}

struct QuotaView: View {
    let title: String; let usage: WindowUsage?
    private var remaining: Int? { usage.map { max(0, Int(100 - $0.usedPercent)) } }
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(remaining.map { "\($0)%" } ?? "—").font(.system(size: 25, weight: .semibold, design: .rounded))
            GeometryReader { proxy in ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.08))
                Capsule().fill((remaining ?? 100) < 15 ? Color.orange : Color.accentColor).frame(width: proxy.size.width * CGFloat(remaining ?? 0) / 100)
            }}.frame(height: 4)
            Text(usage?.resetsAt.map { timeLabel(ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: $0))) } ?? "尚无恢复时间")
                .font(.system(size: 10)).foregroundStyle(.tertiary).lineLimit(1)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(10).background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 9))
    }
}
struct BucketView: View {
    let name: String; let bucket: QuotaBucket
    var body: some View {
        let fraction = bucket.remaining_fraction.map { min(1, max(0, $0)) }
        VStack(alignment: .leading, spacing: 5) {
            Text(name).font(.caption).foregroundStyle(.secondary)
            if bucket.disabled == true { Text("不可用").font(.system(size: 20, weight: .semibold)) }
            else if let amount = bucket.remaining_amount { Text("剩余 \(amount, specifier: "%.0f")").font(.system(size: 20, weight: .semibold, design: .rounded)) }
            else if let fraction { Text("\(Int(fraction * 100))%").font(.system(size: 20, weight: .semibold, design: .rounded)) }
            else { Text("额度未知").font(.system(size: 20, weight: .semibold)) }
            if let fraction, bucket.disabled != true {
                GeometryReader { proxy in
                    Capsule().fill(Color.primary.opacity(0.08)).overlay(alignment: .leading) {
                        Capsule().fill(fraction < 0.15 ? Color.orange : Color.accentColor)
                            .frame(width: proxy.size.width * fraction)
                    }
                }.frame(height: 4)
            }
            Text(bucket.reset_time.map { timeLabel($0) } ?? "尚无恢复时间").font(.system(size: 10)).foregroundStyle(.tertiary).lineLimit(1)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(10).background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 9))
    }
}
struct TaskRow: View {
    @ObservedObject var model: Model; let job: Job; let history: Bool
    @State private var hovering = false
    private var dot: Color { history ? .gray : (job.status == "needs_attention" ? .orange : .accentColor) }
    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(dot).frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 3) {
                Text(job.title?.isEmpty == false ? job.title! : URL(fileURLWithPath: job.cwd).lastPathComponent).font(.system(size: 12, weight: .medium)).foregroundStyle(.primary).lineLimit(1)
                Text("\(timeLabel(job.last_run_at ?? job.completed_at ?? job.due_at)) · \(job.agent ?? "Codex") · \(job.label)\(job.agent == "antigravity" ? " · 可手动恢复" : "")").font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
                if let detail = job.detail, !detail.isEmpty { Text(detail).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(2).textSelection(.enabled) }
            }
            Spacer(minLength: 2)
            Button { model.openJob(job) } label: { Image(systemName: "arrow.up.forward.square") }.help("打开会话")
            if let log = job.log { Button { NSWorkspace.shared.open(URL(fileURLWithPath: log)) } label: { Image(systemName: "doc.text") }.help("查看日志") }
            if ["waiting", "queued"].contains(job.status) {
                Button { if job.agent == "dsh" { model.miniCommand("cancel", job.id) } else { model.execute(["cancel", job.id]) } } label: { Image(systemName: "xmark.circle") }.help("取消任务")
            } else if job.status == "needs_attention" {
                Button { model.execute(["dismiss", job.id]) } label: { Image(systemName: "xmark.circle") }.help("忽略任务")
            }
        }.font(.system(size: 11)).buttonStyle(.borderless).foregroundStyle(.secondary).padding(.horizontal, 9).padding(.vertical, 7)
            .background(hovering ? Color.primary.opacity(0.06) : Color.clear).contentShape(Rectangle()).onHover { hovering = $0 }
            .onTapGesture { model.openJob(job) }
    }
}
struct Dashboard: View {
    @ObservedObject var model: Model
    @Binding var selected: String
    private var subscription: SubscriptionState? { model.subscription(selected) }
    private var usage: Usage? { subscription?.usage ?? (selected == "gpt" ? model.snapshot.usage : nil) }
    private var agents: [AgentInfo] {
        model.snapshot.agents.filter { selected == "claude" ? $0.id == "claude-code" : $0.subscription_id == selected }
    }
    private var reserve: Int { subscription?.weekly_reserve_percent ?? 0 }
    private var jobs: [Job] { model.jobs(for: selected) }
    private var active: [Job] { activeJobs(jobs) }
    private var history: [Job] { historicalJobs(jobs) }
    private var autoResume: Bool { selected == "antigravity" ? (subscription?.monitor_enabled == true) : (subscription?.monitor_enabled == true && subscription?.auto_resume != false) }
    private func setAuto(_ value: Bool) {
        model.configureAutoResume(subscription: selected, enabled: value)
    }
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 3) {
                ForEach(model.subscriptionIDs, id: \.self) { id in
                    let label = model.subscription(id)?.name ?? (id == "antigravity" ? "Antigravity" : id.capitalized)
                    let state = model.subscription(id)?.usage?.primary.map { " · \(max(0, Int(100 - $0.usedPercent)))%" } ?? ""
                    Button { selected = id } label: { Text(label + state).font(.system(size: 11, weight: .medium)).frame(maxWidth: .infinity).padding(.vertical, 6).background(id == selected ? Color(nsColor: .controlBackgroundColor) : .clear, in: RoundedRectangle(cornerRadius: 6)) }
                        .buttonStyle(.plain).foregroundStyle(id == selected ? .primary : .secondary)
                }
            }.padding(3).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9)).padding(.horizontal, 14).padding(.bottom, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                if selected != "claude" {
                    if model.legacy || model.backendNeedsUpgrade || !model.serviceAlive {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                            Text(model.legacy || model.backendNeedsUpgrade ? "后台需要安装或更新" : "后台未连接").font(.caption)
                            Spacer(minLength: 2)
                            Button("安装 / 更新后台") { model.installBackend() }.font(.caption).buttonStyle(.borderless)
                        }.padding(8).background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
                    }
                    if selected == "antigravity" {
                        if let buckets = subscription?.quota_buckets, !buckets.isEmpty { LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) { ForEach(buckets.keys.sorted(), id: \.self) { key in if let bucket = buckets[key] { BucketView(name: key, bucket: bucket) } } } }
                        else { Text("尚未收到额度数据；请在 Antigravity CLI 使用 /usage，或重新连接以开始采集。").font(.caption).foregroundStyle(.secondary).padding(.vertical, 8) }
                    } else { HStack(spacing: 8) { QuotaView(title: "五小时额度", usage: usage?.primary); QuotaView(title: "每周额度", usage: usage?.secondary) } }
                    if selected == "antigravity" {
                        let status = ["configured": "已收到额度", "detected": "已检测 CLI", "missing": "未找到 CLI"]
                        Text("\(status[subscription?.credential_status ?? ""] ?? "等待检测 CLI") · 采集于 \(timeLabel(subscription?.last_poll_at))")
                            .font(.caption).foregroundStyle(.secondary)
                        if let path = subscription?.agy_path, !path.isEmpty { Text(path).font(.system(size: 10, design: .monospaced)).foregroundStyle(.tertiary).lineLimit(1) }
                    }
                    HStack(spacing: 5) {
                        let defaultAgent = ["gpt": "Codex", "minimax": "MiniMax Code", "antigravity": "Antigravity CLI"]
                        Text(agents.isEmpty ? defaultAgent[selected, default: selected] : agents.map(\.name).joined(separator: "、")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        if reserve > 0 { Text("每周保护 \(reserve)%").font(.system(size: 9)).padding(.horizontal, 6).padding(.vertical, 3).background(Color.orange.opacity(0.1), in: Capsule()) }
                        Spacer(minLength: 2)
                        Toggle(selected == "antigravity" ? "中断监控" : "自动续跑", isOn: Binding(get: { autoResume }, set: setAuto)).labelsHidden().toggleStyle(.switch).controlSize(.mini)
                            .disabled(selected == "antigravity" && subscription?.connected != true).help(selected == "antigravity" ? "仅监控 Antigravity 中断，不自动投递" : "同时开启额度监控和自动续跑")
                        Text(selected == "antigravity" ? "中断监控" : "自动续跑").font(.caption)
                    }
                    if let message = subscription?.last_error ?? (selected == "gpt" ? model.snapshot.last_error : nil) {
                        Text(message).font(.caption).foregroundStyle(.orange).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(8).background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 7))
                    }
                } else {
                    Text("Claude").font(.title3.weight(.semibold))
                    Text("已关联：\(agents.first?.name ?? "Claude Code")").font(.caption).foregroundStyle(.secondary)
                    if let agent = agents.first, agent.subscription_id == "third_party" {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("第三方 API").font(.caption.weight(.semibold))
                            Text(agent.host ?? agent.endpoint ?? "接入域名未发现").font(.system(.body, design: .monospaced)).textSelection(.enabled)
                            Text("额度由服务方管理，此处仅展示接入信息").font(.caption).foregroundStyle(.secondary)
                        }.frame(maxWidth: .infinity, alignment: .leading).padding(10).background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
                    } else if agents.first?.access_mode == "official_subscription" {
                        Text("官方订阅接入（待 P2 接入额度监控）").font(.caption).foregroundStyle(.secondary).padding(.vertical, 4)
                    } else { Text("尚未发现 Claude Code 接入配置").font(.caption).foregroundStyle(.secondary).padding(.vertical, 4) }
                }
                if !model.error.isEmpty {
                    Text(model.error).font(.caption).foregroundStyle(.orange).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                }
                if let message = model.snapshot.last_command_error, !message.isEmpty { Text(message).font(.caption).foregroundStyle(.orange).textSelection(.enabled) }
                HStack { Text("进行中 / 待处理").font(.caption.weight(.semibold)); Spacer(); Text("更新于 \(timeLabel(subscription?.last_poll_at ?? model.snapshot.last_poll_at))").font(.system(size: 9)).foregroundStyle(.tertiary) }
                if active.isEmpty { Text("暂无等待续跑的任务").font(.caption).foregroundStyle(.secondary).padding(.vertical, 4) }
                else { taskList(active, history: false) }
                if !history.isEmpty {
                    DisclosureGroup {
                        taskList(history, history: true)
                    } label: {
                        HStack { Text("历史记录 (\(history.count))"); Spacer(); Button("清空") { model.execute(["clear-history", "--subscription", selected]) }.buttonStyle(.borderless).font(.caption).foregroundStyle(.secondary) }
                    }.font(.caption.weight(.medium))
                }
                }.padding(.horizontal, 14).padding(.top, 4).padding(.bottom, 10)
            }
        }
    }
    @ViewBuilder private func taskList(_ items: [Job], history: Bool) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, job in
                TaskRow(model: model, job: job, history: history)
                if index < items.count - 1 { Divider().padding(.leading, 9) }
            }
        }.background(Color.primary.opacity(0.025), in: RoundedRectangle(cornerRadius: 9)).clipShape(RoundedRectangle(cornerRadius: 9))
    }
}
struct SettingsView: View {
    @ObservedObject var model: Model
    @State private var advanced = false
    @State private var agyPath = ""
    private let reserves = [0, 10, 20, 30]
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 7) {
                    Text("MiniMax 账号").font(.caption.weight(.semibold))
                    Picker("地区", selection: Binding(get: { model.miniRegion }, set: model.selectMiniRegion)) { Text("中国站").tag("cn"); Text("国际站").tag("international") }.labelsHidden().pickerStyle(.segmented)
                    HStack { SecureField("API Key", text: $model.miniAPIKey); Button("粘贴") { model.pasteMiniKey() }.buttonStyle(.borderless) }
                    HStack { Text(model.miniAccountMessage.isEmpty ? (model.miniKeySaved ? "该地区已保存 API Key" : "尚未保存 API Key") : model.miniAccountMessage).font(.caption).foregroundStyle(.secondary); Spacer(); Button("保存") { model.saveMiniKey() }.disabled(model.miniAPIKey.isEmpty); Button("删除") { model.removeMiniKey() }.disabled(!model.miniKeySaved) }
                }
                Divider()
                VStack(alignment: .leading, spacing: 7) {
                    Text("Antigravity").font(.caption.weight(.semibold))
                    HStack {
                        TextField("CLI 路径（可选）", text: $agyPath).font(.caption)
                        Button("保存") { model.configureAntigravityPath(agyPath) }
                        Button("选择") { if let path = model.chooseAntigravityPath() { agyPath = path; model.configureAntigravityPath(path) } }
                        Button("清除") { agyPath = ""; model.configureAntigravityPath("") }.buttonStyle(.borderless)
                    }
                    HStack {
                        Button("连接 Antigravity") { model.setAntigravityConnection(true) }
                        Button("断开连接") { model.setAntigravityConnection(false) }.buttonStyle(.borderless)
                    }.disabled(model.busy)
                    if !model.antigravityMessage.isEmpty {
                        Text(model.antigravityMessage).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                }
                Divider()
                VStack(alignment: .leading, spacing: 7) {
                    Text("通用与自动化").font(.caption.weight(.semibold))
                    Toggle("任务状态通知", isOn: Binding(get: { model.notificationEnabled }, set: { model.notificationEnabled = $0; model.setNotifications($0) }))
                    Toggle("登录时启动菜单栏", isOn: Binding(get: { model.loginEnabled }, set: model.setLogin))
                    Picker("每周额度保护", selection: Binding(get: { model.subscription("gpt")?.weekly_reserve_percent ?? 0 }, set: { model.configure(subscription: "all", option: "--weekly-reserve", value: String($0)) })) {
                        ForEach(reserves, id: \.self) { Text($0 == 0 ? "关闭" : "\($0)%").tag($0) }
                    }
                    Toggle("每日预热", isOn: Binding(get: { model.warmupEnabled }, set: { model.warmupEnabled = $0; if !$0 { model.saveWarmup() } }))
                    if model.warmupEnabled {
                        HStack(spacing: 6) {
                            Text("生效模型").font(.caption).foregroundStyle(.secondary)
                            ForEach(["gpt", "minimax"], id: \.self) { id in
                                let label = id == "gpt" ? "GPT" : "MiniMax"
                                let selected = model.warmupTargets.contains(id)
                                Button { if selected { model.warmupTargets.remove(id) } else { model.warmupTargets.insert(id) } } label: {
                                    Text(label).font(.caption.weight(.medium)).padding(.horizontal, 9).padding(.vertical, 4)
                                        .background(selected ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.05), in: Capsule())
                                        .overlay(Capsule().stroke(selected ? Color.accentColor.opacity(0.55) : Color.clear, lineWidth: 1))
                                }.buttonStyle(.plain).foregroundStyle(selected ? Color.accentColor : Color.secondary)
                            }
                        }
                        DatePicker("时间", selection: $model.warmupTime, displayedComponents: .hourAndMinute)
                        Toggle("仅工作日", isOn: $model.weekdays)
                        Button("保存预热计划") { model.saveWarmup() }
                        if let detail = model.snapshot.warmup?.detail, !detail.isEmpty {
                            Text(detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                Divider()
                DisclosureGroup("高级设置", isExpanded: $advanced) {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(model.snapshot.agents) { agent in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(agent.name).font(.caption.weight(.medium))
                                    Text(agent.access_mode == "official_subscription" ? "官方订阅" : (agent.access_mode == "third_party_api" ? "第三方 API" : "未配置"))
                                        .font(.system(size: 10)).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Picker("归属", selection: Binding(get: { agent.override ?? "auto" }, set: { model.setAgentOverride(agent.id, $0) })) {
                                    Text("自动").tag("auto"); Text("GPT").tag("gpt"); Text("MiniMax").tag("minimax"); Text("Claude").tag("claude"); Text("第三方 API").tag("third_party")
                                }.labelsHidden().frame(width: 115)
                            }
                        }
                        HStack { Text("Python"); TextField("路径", text: $model.python).font(.caption); Button("选择") { model.choose("Python") } }
                        HStack { Text("Codex"); TextField("路径", text: $model.codex).font(.caption); Button("选择") { model.choose("Codex") } }
                        HStack { Button("安装 / 更新后台") { model.installBackend() }; Button("打开日志目录") { NSWorkspace.shared.open(model.support) }; Button("卸载后台") { model.execute(["uninstall"]) } }
                        if model.snapshot.agents.contains(where: { $0.id == "dsh" }) {
                            DisclosureGroup("遗留 dsh 适配器") { Button("安装 / 更新适配器") { model.execute(["minimax-install"]) } }
                        }
                    }.padding(.top, 6)
                }.font(.caption.weight(.semibold))
            }.font(.system(size: 12)).padding(14).onAppear { agyPath = model.subscription("antigravity")?.agy_path ?? "" }
        }
    }
}
struct RootView: View {
    @ObservedObject var model: Model
    @State private var showingSettings = false
    @State private var selectedModel = "gpt"
    @State private var hoveringQuit = false
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 7) {
                if showingSettings {
                    Button { showingSettings = false } label: { Label("返回", systemImage: "chevron.left") }.buttonStyle(.borderless)
                    Text("设置").font(.headline)
                    Spacer()
                } else {
                    Circle().fill(model.serviceAlive ? Color.green : Color.orange).frame(width: 7, height: 7)
                    Text("任务接力").font(.headline)
                    Spacer()
                    Button { model.refreshSubscription("all") } label: { if model.busy { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.clockwise") } }.buttonStyle(.borderless).help("刷新全部")
                    Button { showingSettings = true } label: { Image(systemName: "gearshape") }.buttonStyle(.borderless).help("设置")
                }
            }.padding(.top, 12).padding(.horizontal, 14).padding(.bottom, 8)
            if showingSettings { SettingsView(model: model) }
            else { Dashboard(model: model, selected: $selectedModel) }
            if !model.error.isEmpty && showingSettings { Text(model.error).font(.caption).foregroundStyle(.orange).textSelection(.enabled).lineLimit(2).padding(.horizontal, 14).padding(.vertical, 5) }
            Divider()
            HStack {
                Text("v0.6.0 · \(model.serviceAlive ? "后台运行中" : "后台未连接")").font(.system(size: 10)).foregroundStyle(.secondary)
                Spacer()
                Button("退出") { NSApp.terminate(nil) }.buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(hoveringQuit ? .primary : .secondary).onHover { hoveringQuit = $0 }
            }.padding(.horizontal, 14).padding(.vertical, 8)
        }.frame(width: 390, height: 540)
    }
}
@MainActor final class Delegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    var item: NSStatusItem!
    let popover = NSPopover()
    var model: Model!
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = AppEditing.menu()
        model = Model()
        UNUserNotificationCenter.current().delegate = self
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let menuIcon = NSImage(size: NSSize(width: 20, height: 20), flipped: false) { rect in
            NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: nil)?.draw(in: rect)
            NSImage(systemSymbolName: "play.fill", accessibilityDescription: nil)?.draw(in: NSRect(x: 7, y: 6, width: 7, height: 8))
            return true
        }
        menuIcon.isTemplate = true
        menuIcon.accessibilityDescription = "任务接力 · 额度恢复后继续任务"
        item.button?.toolTip = "任务接力 · 额度与任务监控"
        item.button?.image = menuIcon
        item.button?.target = self; item.button?.action = #selector(toggle)
        popover.contentSize = NSSize(width: 390, height: 540); popover.behavior = .transient
        popover.contentViewController = NSHostingController(rootView: RootView(model: model))
        toggle()
    }
    @objc func toggle() {
        if popover.isShown { popover.performClose(nil) } else if let button = item.button { popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY); NSApp.activate(ignoringOtherApps: true) }
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) { completionHandler([.banner, .sound]) }
}
if CommandLine.arguments.contains("--editing-smoke-test") {
    MainActor.assumeIsolated {
        let application = NSApplication.shared
        application.setActivationPolicy(.prohibited)
        guard AppEditing.verify(), APIKeyPaste.value("  example-key\n") == "example-key",
              APIKeyPaste.value(nil) == nil, APIKeyPaste.value(" \n ") == nil,
              APIKeyPaste.value("key with spaces") == nil else {
            fputs("Editing regression: missing shortcuts or invalid paste handling\n", stderr); exit(1)
        }
        print("Edit shortcuts and secure paste handling: OK"); exit(0)
    }
}
if CommandLine.arguments.contains("--keychain-smoke-test") {
    do { try MiniMaxKeychain.smokeTest(); print("Keychain save/read/delete: OK"); exit(0) }
    catch { fputs("Keychain test failed: \(error.localizedDescription)\n", stderr); exit(1) }
}
if CommandLine.arguments.contains("--smoke-test") {
    guard let iconPath = Bundle.main.path(forResource: "AppIcon", ofType: "icns"),
          let icon = NSImage(contentsOfFile: iconPath), !icon.representations.isEmpty else {
        fputs("Missing or invalid icon resources\n", stderr); exit(3)
    }
    print("Native icon resources: OK")
    let sample = #"{"schema_version":2,"backend_version":"0.6.0","monitor_enabled":true,"notifications":true,"warmup":{"enabled":true,"time":"08:00","cwd":null,"targets":["gpt","minimax"],"weekdays_only":true,"detail":null,"results":{}},"jobs":[{"id":"job-gpt","title":"Fixture title","thread":"thread-gpt","cwd":"/tmp/gpt-project","status":"waiting","due_at":"2026-11-25T10:00:00+08:00","last_run_at":null,"completed_at":null,"log":null,"detail":"quota wait","subscription_id":"gpt","agent":"codex"},{"id":"job-mini","title":"Mini task","thread":"thread-mini","cwd":"/tmp/mini-project","status":"running","due_at":"2026-11-25T10:00:00+08:00","last_run_at":"2026-11-24T10:00:00+08:00","completed_at":null,"log":"/tmp/mini.log","detail":"running","subscription_id":"minimax","agent":"minimax-code"},{"id":"job-observing","title":"Observe only","thread":"thread-observing","cwd":"/tmp/observe","status":"observing","due_at":"2026-11-25T10:00:00+08:00","last_run_at":null,"completed_at":null,"log":null,"detail":null,"subscription_id":"gpt","agent":"codex"}],"usage":{"allowed":false,"primary":{"usedPercent":100,"resetsAt":1793190745},"secondary":null},"last_poll_at":"2026-11-24T10:00:00+08:00","service_heartbeat":"2026-11-24T10:00:00+08:00","last_error":null,"subscriptions":{"gpt":{"id":"gpt","name":"GPT / OpenAI","quota_source":"codex-app-server","credential_status":"configured","monitor_enabled":true,"auto_resume":true,"weekly_reserve_percent":20,"usage":{"allowed":false,"primary":{"usedPercent":100,"resetsAt":1793190745},"secondary":{"usedPercent":20,"resetsAt":1793790745}},"last_poll_at":"2026-11-24T10:00:00+08:00","last_error":null},"minimax":{"id":"minimax","name":"MiniMax","quota_source":"minimax-api-keychain","region":"cn","credential_status":"configured","monitor_enabled":true,"auto_resume":true,"weekly_reserve_percent":0,"usage":{"allowed":true,"primary":{"usedPercent":10,"resetsAt":1793190745},"secondary":{"usedPercent":5,"resetsAt":1793790745}},"last_poll_at":"2026-11-24T10:00:00+08:00","last_error":null}},"agents":[{"id":"codex","name":"Codex","installed":true,"access_mode":"official_subscription","endpoint":null,"auth_mode":"chatgpt","detected_subscription":"gpt","override":null,"subscription_id":"gpt","note":""},{"id":"minimax-code","name":"MiniMax Code","installed":true,"access_mode":"official_subscription","endpoint":"https://api.minimax.chat","auth_mode":null,"detected_subscription":"minimax","override":null,"subscription_id":"minimax","note":""},{"id":"claude-code","name":"Claude Code","installed":true,"access_mode":"third_party_api","endpoint":"https://llmapi.bilibili.co","auth_mode":null,"detected_subscription":"third_party","override":null,"subscription_id":"third_party","note":"第三方 API"}],"agent_overrides":{}}"#
    do {
        let fixturePath = CommandLine.arguments.dropFirst().first(where: { !$0.hasPrefix("--") })
        let state = try JSONDecoder().decode(Snapshot.self, from: fixturePath.map { try Data(contentsOf: URL(fileURLWithPath: $0)) } ?? Data(sample.utf8))
        if fixturePath == nil {
            let agySample = #"""
            {"schema_version":2,"backend_version":"0.7.0","subscriptions":{"antigravity":{
                "id":"antigravity","name":"Antigravity","quota_source":"official-cli-events",
                "connected":true,"monitor_enabled":true,"auto_resume":false,
                "quota_buckets":{"gemini-weekly":{"remaining_fraction":0.3,"reset_time":"2026-12-01T08:00:00Z"},
                                 "credits":{"remaining_amount":24},"unknown":{"reset_time":"2026-12-02T08:00:00Z"},
                                 "disabled":{"disabled":true}}
            }}}
            """#
            let agyState = try JSONDecoder().decode(Snapshot.self, from: Data(agySample.utf8))
            let agy = agyState.subscriptions["antigravity"]
            guard state.subscriptions["antigravity"] == nil,
                  agy?.connected == true, agy?.auto_resume == false,
                  agy?.quota_buckets?["gemini-weekly"]?.remaining_fraction == 0.3,
                  agy?.quota_buckets?["credits"]?.remaining_amount == 24,
                  agy?.quota_buckets?["unknown"]?.remaining_fraction == nil,
                  agy?.quota_buckets?["disabled"]?.disabled == true else {
                fputs("Antigravity quota decoding regression\n", stderr); exit(2)
            }
            print("Native Antigravity quota decoding: OK")
            let calendar = Calendar.current
            let now = calendar.date(from: DateComponents(year: 2000, month: 1, day: 2, hour: 12))!
            let yesterday = calendar.date(byAdding: .day, value: -1, to: now)!
            let formatter = ISO8601DateFormatter(); formatter.timeZone = .current
            let crossDay = timeLabel(formatter.string(from: yesterday), now: now)
            let fixtures = state.jobs + [
                Job(id: "finished", title: nil, thread: "f", cwd: "/tmp/f", status: "finished", due_at: "1999-12-30T10:00:00Z", last_run_at: nil, completed_at: "2000-01-01T10:00:00Z", log: nil, detail: nil, subscription_id: "gpt", agent: "codex"),
                Job(id: "old-attention", title: nil, thread: "a", cwd: "/tmp/a", status: "needs_attention", due_at: "1999-12-20T10:00:00Z", last_run_at: nil, completed_at: nil, log: nil, detail: nil, subscription_id: "gpt", agent: "codex"),
                Job(id: "recent-attention", title: nil, thread: "r", cwd: "/tmp/r", status: "needs_attention", due_at: "2000-01-01T10:00:00Z", last_run_at: nil, completed_at: nil, log: nil, detail: nil, subscription_id: "gpt", agent: "codex"),
                Job(id: "dismissed", title: nil, thread: "d", cwd: "/tmp/d", status: "dismissed", due_at: "2000-01-01T10:00:00Z", last_run_at: nil, completed_at: nil, log: nil, detail: nil, subscription_id: "gpt", agent: "codex"),
            ]
            let live = activeJobs(fixtures, now: now)
            let archived = historicalJobs(fixtures, now: now)
            let expectedOrder = activeJobs([fixtures[0], fixtures[1]], now: now).map(\.id)
            guard state.schema_version == 2, state.warmup?.targets == ["gpt", "minimax"], state.warmup?.cwd == nil, state.subscriptions["gpt"]?.weekly_reserve_percent == 20,
                  state.subscriptions["minimax"]?.usage?.primary?.usedPercent == 10,
                  state.agents.count == 3, state.jobs.first?.title == "Fixture title",
                  state.jobs.first?.subscription_id == "gpt", state.jobs.first?.agent == "codex",
                  live.map(\.id).contains("recent-attention"), live.map(\.id).contains("job-gpt"),
                  !live.map(\.id).contains("observing"), !live.map(\.id).contains("dismissed"),
                  archived.map(\.id).contains("finished"), archived.map(\.id).contains("old-attention"),
                  !archived.map(\.id).contains("recent-attention"), !archived.map(\.id).contains("dismissed"), expectedOrder.first == "job-gpt",
                  crossDay.contains("/"), Model.safeConversationID("conv-01"), !Model.safeConversationID("conv;rm -rf"), Model.shellQuote("/tmp/a'b") == "'/tmp/a'\\''b'" else {
                fputs("Schema v2, task grouping/order, or cross-day time formatting regression\n", stderr); exit(2)
            }
        }
        print("Native schema v2 decoding and UI data checks: OK (\(state.jobs.count) jobs)"); exit(0)
    } catch { fputs("\(error)\n", stderr); exit(1) }
}
MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = Delegate()
    application.delegate = delegate
    application.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { application.run() }
}
