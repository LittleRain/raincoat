import Foundation
import Security

enum MiniMaxKeychain {
    static let service = "local.taskrelay.minimax"
    private static func query(_ region: String, service: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service, kSecAttrAccount as String: region]
    }
    static func contains(_ region: String, service: String = service) -> Bool {
        var request = query(region, service: service)
        request[kSecReturnAttributes as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        return SecItemCopyMatching(request as CFDictionary, nil) == errSecSuccess
    }
    static func save(_ key: String, region: String, service: String = service) throws {
        let request = query(region, service: service)
        let value = [kSecValueData as String: Data(key.utf8)]
        var status = SecItemUpdate(request as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            var item = request
            item[kSecValueData as String] = Data(key.utf8)
            item[kSecAttrLabel as String] = "任务接力 · MiniMax (\(region))"
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw failure(status) }
    }
    static func remove(_ region: String, service: String = service) throws {
        let status = SecItemDelete(query(region, service: service) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw failure(status) }
    }
    static func failure(_ status: OSStatus) -> NSError {
        NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [NSLocalizedDescriptionKey:
            (SecCopyErrorMessageString(status, nil) as String?) ?? "钥匙串操作失败 (\(status))"])
    }
    static func smokeTest() throws {
        let temporaryService = "local.taskrelay.test.\(UUID().uuidString)"
        defer { try? remove("cn", service: temporaryService) }
        try save("non-secret-test-value", region: "cn", service: temporaryService)
        guard contains("cn", service: temporaryService), !contains("international", service: temporaryService) else { throw failure(errSecInternalError) }
        var request = query("cn", service: temporaryService)
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data,
              String(data: data, encoding: .utf8) == "non-secret-test-value" else { throw failure(status) }
        try remove("cn", service: temporaryService)
        guard !contains("cn", service: temporaryService) else { throw failure(errSecInternalError) }
    }
}
