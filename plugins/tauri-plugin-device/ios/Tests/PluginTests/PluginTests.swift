import XCTest
@testable import tauri_plugin_device

final class DevicePluginTests: XCTestCase {
    func testExample() throws {
        let plugin = DevicePlugin()
        XCTAssertNotNil(plugin)
    }
}
