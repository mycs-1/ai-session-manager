import SwiftUI

struct MainWindowView: View {
    @ObservedObject var store: AppStore

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    if let icon = Bundle.main.image(forResource: "AppIcon") {
                        Image(nsImage: icon).resizable().frame(width: 22, height: 22)
                    }
                    Text("会话清理").font(.system(size: 14, weight: .semibold))
                }.padding(.horizontal, 12).padding(.top, 44).padding(.bottom, 20)
                ForEach(SidebarTab.allCases) { tab in
                    Button { store.selectedTab = tab } label: {
                        HStack(spacing: 12) {
                            Image(systemName: tab.symbolName).frame(width: 20)
                            Text(tab.title)
                            Spacer()
                            if tab == .orphans && store.effectiveOrphanCount > 0 {
                                Text("\(store.effectiveOrphanCount)").font(.caption.bold()).monospacedDigit()
                                    .padding(.horizontal, 8).foregroundStyle(Theme.buttonText)
                                    .background(Theme.buttonPrimary, in: Capsule())
                            }
                        }.padding(.horizontal, 12).frame(height: 36)
                        .modifier(MuseRowBackground(selected: store.selectedTab == tab))
                    }.buttonStyle(.plain)
                }
                Spacer()
                HStack(spacing: 8) {
                    Circle().fill(store.isConnected ? Theme.statusOnline : Theme.statusInactive).frame(width: 8, height: 8)
                    Text(store.status?.mode.headerLabel ?? "后台服务未启动").lineLimit(1)
                        .font(.caption).foregroundStyle(Theme.textSecondary)
                }.padding(12)
            }.padding(.horizontal, 12).padding(.bottom, 8).frame(width: 212).background(Theme.bgSidebar)
            Rectangle().fill(Theme.borderSubtle).frame(width: 1)
            detailContent.padding(.top, 24).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .ignoresSafeArea(.container, edges: .top)
        .foregroundStyle(Theme.textPrimary).tint(Theme.buttonPrimary).background(Theme.bgPrimary)
        .frame(minWidth: 880, minHeight: 560)
        .task(id: store.selectedTab) {
            await loadDataForCurrentTab()
        }
    }

    @ViewBuilder
    private var detailContent: some View {
        switch store.selectedTab {
        case .overview:
            OverviewView(store: store)
        case .orphans:
            OrphansView(store: store)
        case .sessions:
            SessionsView(store: store)
        case .actions:
            ActionsView(store: store)
        case .settings:
            SettingsView(store: store)
        }
    }

    private func loadDataForCurrentTab() async {
        await store.refreshStatus()
        switch store.selectedTab {
        case .overview:
            break
        case .orphans:
            await store.loadOrphans(refresh: store.status?.orphanCount != store.orphanScan?.totalOrphans)
        case .sessions:
            await store.loadSessions()
        case .actions:
            await store.loadActions()
        case .settings:
            await store.loadConfig()
        }
    }
}

// MARK: - Shared Minimalist Primitives (Zero Nested Cards)

struct FeedbackBanner: View {
    let message: BannerMessage
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: message.isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                .foregroundStyle(message.isError ? Theme.statusOffline : Theme.statusOnline)
            Text(message.text)
                .font(.callout)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(2)
            Spacer()
            Button {
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.textSecondary)
            }
            .buttonStyle(MuseGhostIconButtonStyle())
            .accessibilityLabel("关闭提示")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill((message.isError ? Theme.statusOffline : Theme.statusOnline).opacity(0.08))
        )
    }
}

struct InlineTag: View {
    let text: String
    let tint: Color

    var body: some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(
                Capsule()
                    .fill(tint.opacity(0.12))
            )
    }
}
