export const KIKI_RELAY_PLUGIN_ID = 'kiki-relay';

function summarizeRelayTone(liveStatus) {
  const localRunning = liveStatus?.localServer?.state === 'running';
  if (!liveStatus || typeof liveStatus !== 'object') {
    return {
      dotTone: 'idle',
      badgeText: undefined,
      summaryZh: '尚未同步中转状态',
      summaryEn: 'Relay status not synced yet',
    };
  }

  const nodes = Array.isArray(liveStatus.nodes) ? liveStatus.nodes : [];
  const enabledNodes = nodes.filter((n) => n && n.enabled !== false);
  if (enabledNodes.length === 0) {
    return {
      dotTone: localRunning ? 'active' : 'none',
      badgeText: undefined,
      summaryZh: localRunning ? '本机中转服务端运行中' : '尚未配置中转节点',
      summaryEn: localRunning ? 'Local relay server running' : 'No relay nodes configured',
    };
  }

  const homeNode =
    enabledNodes.find((n) => liveStatus.homeNodeId && n.id === liveStatus.homeNodeId) ||
    enabledNodes.find((n) => n.slot === 'home') ||
    null;
  const connectedNodes = enabledNodes.filter((n) => Boolean(n.connected));
  const connectingNodes = enabledNodes.filter((n) => n.slot === 'connecting');
  const preferredId = liveStatus.policy?.preferredNodeId || null;
  const fallbackActive =
    Boolean(liveStatus.preferredFallbackReason) ||
    Boolean(preferredId && homeNode && homeNode.id !== preferredId);

  if (homeNode && homeNode.connected) {
    const rtt = typeof homeNode.rttMs === 'number' && Number.isFinite(homeNode.rttMs)
      ? Math.round(homeNode.rttMs)
      : undefined;
    const degraded = fallbackActive || (rtt !== undefined && rtt >= 1000);
    const badgeText = rtt !== undefined ? `${rtt}ms`.slice(0, 12) : undefined;
    const regionPart = homeNode.region ? ` (${homeNode.region})` : '';
    const rttPart = rtt !== undefined ? ` · ${rtt} ms` : '';
    const fallbackPartZh = liveStatus.preferredFallbackReason ? ` · ${liveStatus.preferredFallbackReason}` : '';
    return {
      dotTone: degraded ? 'warn' : 'ok',
      badgeText,
      summaryZh: `${homeNode.label || homeNode.id}${regionPart}${rttPart}${fallbackPartZh}`,
      summaryEn: `${homeNode.label || homeNode.id}${regionPart}${rttPart}${fallbackActive ? ' (fallback)' : ''}`,
    };
  }

  if (connectedNodes.length > 0) {
    const first = connectedNodes[0];
    const rtt = typeof first.rttMs === 'number' && Number.isFinite(first.rttMs)
      ? Math.round(first.rttMs)
      : undefined;
    return {
      dotTone: 'warn',
      badgeText: rtt !== undefined ? `${rtt}ms`.slice(0, 12) : undefined,
      summaryZh: `热备节点在线 (${connectedNodes.length}/${enabledNodes.length})`,
      summaryEn: `Standby online (${connectedNodes.length}/${enabledNodes.length})`,
    };
  }

  if (connectingNodes.length > 0) {
    return {
      dotTone: 'active',
      badgeText: undefined,
      summaryZh: '正在连接中转节点',
      summaryEn: 'Connecting to relay nodes',
    };
  }

  return {
    dotTone: 'error',
    badgeText: undefined,
    summaryZh: `中转离线 (${enabledNodes.length} 个节点不可达)`,
    summaryEn: `Relay offline (${enabledNodes.length} unreachable)`,
  };
}

export function buildRelayGuiSlots(pluginId = KIKI_RELAY_PLUGIN_ID, liveStatus = null) {
  const { dotTone, badgeText, summaryZh, summaryEn } = summarizeRelayTone(liveStatus);
  return [
    {
      slot: 'rail-item',
      pluginId,
      id: 'panel:relay',
      icon: 'globe',
      title: {
        default: 'Encrypted Relay',
        en: 'Encrypted Relay',
        zh: '加密中转',
      },
      tooltip: {
        default: `Encrypted Relay — ${summaryEn}`,
        en: `Encrypted Relay — ${summaryEn}`,
        zh: `加密中转 — ${summaryZh}`,
      },
      panelId: 'relay',
      openMode: 'page',
      defaultPinned: true,
      dotTone,
      ...(badgeText ? { badgeText } : {}),
      bridge: 'kiki.panel.v1',
      order: 20,
    },
  ];
}

export function createRelaySlotHandlers(relayService, { pluginId = KIKI_RELAY_PLUGIN_ID } = {}) {
  return {
    async 'E12:server-gui-slots'(payload = {}) {
      const kind = payload?.kind ?? payload?.action ?? 'describe';
      if (kind === 'describe') {
        const snapshot = typeof relayService.peekStatus === 'function'
          ? await relayService.peekStatus({ maxAgeMs: 5_000 })
          : null;
        return {
          guiSlots: buildRelayGuiSlots(pluginId, snapshot),
          routes: [],
        };
      }
      return {
        guiSlots: buildRelayGuiSlots(pluginId, relayService.lastAuthoritativeSnapshot?.() ?? null),
        routes: [],
      };
    },
  };
}
