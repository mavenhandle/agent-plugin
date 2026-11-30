import AVFoundation
import SwiftUI

final class Scanner {
    let device = AVCaptureDevice.default(for: .video)
    func remember(_ code: String) {
        UserDefaults.standard.set(code, forKey: "lastCode")
    }
}
