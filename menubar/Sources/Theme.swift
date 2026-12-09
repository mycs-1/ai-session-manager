import AppKit
import SwiftUI

enum Theme {
    static let card: CGFloat = 16, control: CGFloat = 12, row: CGFloat = 10

    private static func color(_ light: Int, _ dark: Int? = nil) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let rgb = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark ?? light : light
            return NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        })
    }
    static let bgPrimary = color(0xFCFCFC, 0x141517)
    static let bgPanel = color(0xFEFEFE, 0x1B1C1F)
    static let bgSidebar = color(0xF5F6F7, 0x17181B)
    static let bgHover = color(0xF6F6F6, 0x232529)
    static let bgSelected = color(0xE8EAEB, 0x2B2E33)
    static let textPrimary = color(0x101112, 0xF2F3F5)
    static let textSecondary = color(0x7B7D80, 0x9A9DA2)
    static let textPlaceholder = color(0xA1A4A7, 0x6E7176)
    static let borderSubtle = color(0xE5E7E8, 0x2C2E33)
    static let accentSubtle = color(0xDCE5EB, 0x24303A)
    static let buttonPrimary = color(0x101112, 0xF2F3F5)
    static let buttonText = color(0xFFFFFF, 0x101112)
    static let statusOnline = color(0x34A853)
    static let statusOffline = color(0xE05252)
    static let statusWarning = color(0xD97706)
    static let statusInactive = color(0xA1A4A7)
}

struct MuseSurface<Content: View>: View {
    @ViewBuilder var content: () -> Content
    var body: some View {
        content().padding(20).frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.bgPanel, in: RoundedRectangle(cornerRadius: Theme.card))
            .overlay { RoundedRectangle(cornerRadius: Theme.card).strokeBorder(Theme.borderSubtle) }
    }
}

private final class HoverState: ObservableObject { @Published var active = false }

private enum ButtonKind { case primary, secondary, destructive, ghost }
private struct MuseButtonBody: View {
    let config: ButtonStyle.Configuration
    let kind: ButtonKind
    @StateObject private var hover = HoverState()
    private var hovering: Bool { hover.active }
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        config.label.font(.callout.weight(.medium)).lineLimit(1)
            .padding(.horizontal, kind == .ghost ? 8 : 12).padding(.vertical, 8)
            .foregroundStyle(kind == .primary ? Theme.buttonText : kind == .destructive ? Color.white : Theme.textPrimary)
            .background(fill, in: RoundedRectangle(cornerRadius: Theme.control))
            .overlay { if kind == .secondary { RoundedRectangle(cornerRadius: Theme.control).strokeBorder(Theme.borderSubtle) } }
            .contentShape(Rectangle())
            .opacity(!enabled ? 0.45 : config.isPressed ? 0.68 : hovering && (kind == .primary || kind == .destructive) ? 0.85 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hovering)
            .onHover { hover.active = $0 }
    }
    private var fill: Color {
        switch kind {
        case .primary: return Theme.buttonPrimary
        case .destructive: return Theme.statusOffline
        case .secondary: return hovering && enabled ? Theme.bgHover : Theme.bgPanel
        case .ghost: return hovering && enabled ? Theme.bgHover : .clear
        }
    }
}

struct MusePrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        MuseButtonBody(config: configuration, kind: .primary)
    }
}
struct MuseSecondaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        MuseButtonBody(config: configuration, kind: .secondary)
    }
}
struct MuseDestructiveButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        MuseButtonBody(config: configuration, kind: .destructive)
    }
}
struct MuseGhostIconButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        MuseButtonBody(config: configuration, kind: .ghost)
    }
}
struct MuseSegmentedControl<Value: Hashable>: View {
    let label: String
    let options: [Value]
    @Binding var selection: Value
    let title: (Value) -> String
    private final class HoveredOption: ObservableObject { @Published var value: Value? }
    @StateObject private var hover = HoveredOption()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isEnabled) private var enabled
    var body: some View {
        HStack(spacing: 0) {
            ForEach(options, id: \.self) { value in
                Button { selection = value } label: {
                    Text(title(value)).font(.callout.weight(selection == value ? .semibold : .regular))
                        .lineLimit(1).padding(.horizontal, 8).padding(.vertical, 4)
                        .background {
                            if selection == value {
                                RoundedRectangle(cornerRadius: 8).fill(Theme.bgPanel)
                                    .shadow(color: Theme.textPrimary.opacity(0.1), radius: 1, y: 1)
                            } else if enabled && hover.value == value {
                                RoundedRectangle(cornerRadius: 8).fill(Theme.bgHover)
                            }
                        }.contentShape(Rectangle())
                }.buttonStyle(.plain)
                .onHover { over in
                    if over { hover.value = value } else if hover.value == value { hover.value = nil }
                }
                .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hover.value)
                .accessibilityAddTraits(selection == value ? .isSelected : [])
            }
        }.padding(4).background(Theme.bgSelected, in: RoundedRectangle(cornerRadius: Theme.control))
        .opacity(enabled ? 1 : 0.5).accessibilityElement(children: .contain).accessibilityLabel(label)
    }
}
struct MuseRowBackground: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let selected: Bool
    @StateObject private var hover = HoverState()
    private var hovering: Bool { hover.active }
    func body(content: Content) -> some View {
        content.background(selected ? Theme.bgSelected : hovering ? Theme.bgHover : .clear,
                           in: RoundedRectangle(cornerRadius: Theme.row))
            .contentShape(Rectangle()).onHover { hover.active = $0 }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hovering)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: selected)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
