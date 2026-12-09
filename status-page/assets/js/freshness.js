export function applyServiceFreshness(service, now = Date.now(), maintenances = []) {
  const activeMaintenance = maintenances.find((item) =>
    (item.service === service.id || item.service === 'all') &&
    item.status !== 'completed' &&
    Number.isFinite(Date.parse(item.startsAt)) &&
    Number.isFinite(Date.parse(item.endsAt)) &&
    Date.parse(item.startsAt) <= now &&
    Date.parse(item.endsAt) >= now)
  const current = activeMaintenance
    ? { ...service, status: 'maintenance', statusReason: null, maintenance: activeMaintenance }
    : service
  const lastCheckedAt = Date.parse(current.lastCheckedAt)
  const staleAfterMs = Number(current.staleAfterMs)
  const maintenanceEndsAt = Date.parse(current.maintenance?.endsAt)
  const maintenanceEnded = current.status === 'maintenance'
    && Number.isFinite(maintenanceEndsAt)
    && maintenanceEndsAt <= now
  const stale = current.status !== 'maintenance'
    && (!Number.isFinite(lastCheckedAt) || !Number.isFinite(staleAfterMs) || now - lastCheckedAt > staleAfterMs)
  return maintenanceEnded || stale
    ? { ...current, status: 'unknown', statusReason: 'stale-data' }
    : current
}
