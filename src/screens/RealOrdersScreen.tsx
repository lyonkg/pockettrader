import React, { useEffect, useState } from 'react';
import { Alert, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Button, Card, Row } from '../components/ui';
import { useKrakenPaper } from '../kraken/KrakenPaperContext';
import { PAPER_START_EUR, valuePaper } from '../kraken/paper';
import { CONFIRM_ABOVE, LABELS, usageForDay } from '../kraken/risk';
import { SIGNAL_FEED_URL } from '../kraken/config';
import { PaperOrder, PriceSource, RiskLimits } from '../kraken/types';
import { colors } from '../theme';

export function fmtEur(n: number | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const [i, d] = Math.abs(n).toFixed(digits).split('.');
  return `${n < 0 ? '-' : ''}${i.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${d ? ',' + d : ''} €`;
}
const fmtPrice = (n?: number) => (n == null ? '—' : fmtEur(n, n < 1 ? 5 : 2));
const fmtVol = (n: number) => (n === 0 ? '0' : parseFloat(n.toFixed(8)).toString().replace('.', ','));
const fmtTime = (ts?: number) =>
  ts == null ? '—' : new Date(ts).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

const SOURCE_LABEL: Record<PriceSource, string> = { kraken: 'Kraken (public)', coingecko: 'CoinGecko (repli)', mock: 'Simulé (hors ligne)' };

function confirmFr(title: string, msg: string, ok: string, onOk: () => void) {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined' && window.confirm(`${title}\n\n${msg}`)) onOk();
    return;
  }
  Alert.alert(title, msg, [{ text: 'Annuler', style: 'cancel' }, { text: ok, style: 'destructive', onPress: onOk }]);
}
function info(title: string, msg: string) {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined') window.alert(`${title}\n\n${msg}`);
    return;
  }
  Alert.alert(title, msg);
}

function Badge({ label, color, testID }: { label: string; color: string; testID?: string }) {
  return (
    <View testID={testID} style={[styles.badge, { backgroundColor: color + '2E' }]}>
      <Text style={[styles.badgeText, { color }]}>{label}</Text>
    </View>
  );
}

function OrderRow({ o, onAccept, onRefuse }: { o: PaperOrder; onAccept?: () => void; onRefuse?: () => void }) {
  const sideColor = o.side === 'buy' ? colors.green : colors.red;
  return (
    <View style={styles.order} testID={`paper-order-${o.status}`}>
      <View style={styles.orderHead}>
        <Text style={[styles.bold, { color: sideColor }]}>{o.side === 'buy' ? 'ACHAT' : 'VENTE'} {o.asset}</Text>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          {o.test ? <Badge label="TEST" color={colors.accent} /> : null}
          <Text style={styles.muted}>{fmtTime(o.createdAt)}</Text>
        </View>
      </View>
      <Text style={styles.body}>
        {fmtEur(o.amountEur)} · prix du signal {fmtPrice(o.signalPrice)}
      </Text>
      <Text style={styles.muted} numberOfLines={3}>{o.reason}</Text>
      {o.status === 'executed' ? (
        <Text style={styles.body}>
          Exécuté : {fmtVol(o.volume ?? 0)} {o.asset} à {fmtPrice(o.fillPrice)} = {fmtEur(o.costEur)} (frais {fmtEur(o.feeEur, 4)})
        </Text>
      ) : null}
      {o.statusReason && o.status !== 'executed' ? (
        <Text style={[styles.reason, { color: o.status === 'refused' ? colors.muted : colors.yellow }]}>Motif : {o.statusReason}</Text>
      ) : null}
      {onAccept && onRefuse ? (
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
          <Button title="Accepter" color={colors.green} onPress={onAccept} style={{ flex: 1, paddingVertical: 10 }} testID="accept-order" />
          <Button title="Refuser" color={colors.border} onPress={onRefuse} style={{ flex: 1, paddingVertical: 10 }} testID="refuse-order" />
        </View>
      ) : null}
    </View>
  );
}

const LIMIT_KEYS: (keyof RiskLimits)[] = ['maxPerOrderEur', 'maxPerDayEur', 'maxOrdersPerDay', 'cooldownMin', 'maxDeviationPct'];

export default function RealOrdersScreen() {
  const k = useKrakenPaper();
  const { state, prices } = k;
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    setDraft(Object.fromEntries(LIMIT_KEYS.map((key) => [key, String(state.limits[key]).replace('.', ',')])));
  }, [state.limits]);

  const now = Date.now();
  const val = valuePaper(state, prices);
  const usage = usageForDay(state.orders, now);
  const pending = state.orders.filter((o) => o.status === 'pending').reverse();
  const executed = state.orders.filter((o) => o.status === 'executed').reverse();
  const rejected = state.orders.filter((o) => o.status === 'refused' || o.status === 'blocked' || o.status === 'cancelled').reverse();
  const sources = [...new Set(Object.values(prices).map((p) => p?.source).filter(Boolean))] as PriceSource[];
  const ks = state.killSwitch.active;

  const saveLimits = () => {
    const parsed: Partial<RiskLimits> = {};
    for (const key of LIMIT_KEYS) parsed[key] = Number(String(draft[key] ?? '').replace(',', '.').trim());
    const r = k.setLimits(parsed, false);
    if (!r.ok) return setMsg(r.error);
    if (r.needsConfirmation) {
      confirmFr(
        'Relever les limites ?',
        `${r.warnings.join('\n')}\n\nLes limites validées sont ${CONFIRM_ABOVE.maxPerOrderEur} € par ordre et ${CONFIRM_ABOVE.maxPerDayEur} € par jour. Confirmez-vous ce relèvement ?`,
        'Confirmer',
        () => {
          const r2 = k.setLimits(parsed, true);
          setMsg(r2.ok ? 'Limites relevées (confirmé).' : r2.error);
        },
      );
      return;
    }
    setMsg('Limites enregistrées.');
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ padding: 16, gap: 14 }} testID="real-orders-screen">
      <View style={styles.banner} testID="paper-banner">
        <Badge label="SIMULÉ" color={colors.yellow} testID="simule-badge" />
        <Text style={styles.bannerText}>
          Mode papier Kraken : aucun ordre réel, aucun compte ni clé Kraken nécessaires. Prix réels Kraken, exécution simulée.
        </Text>
      </View>

      {ks ? (
        <Card style={{ borderColor: colors.red, backgroundColor: 'rgba(239,68,68,0.12)' }}>
          <Text style={[styles.section, { color: colors.red, marginTop: 0 }]}>⛔ Arrêt d'urgence ACTIF</Text>
          <Text style={styles.body}>Depuis {fmtTime(state.killSwitch.since)}. Toute exécution est stoppée et les nouveaux signaux sont bloqués.</Text>
          <Button
            title="Réarmer (désactiver l'arrêt d'urgence)"
            color={colors.border}
            onPress={() => confirmFr('Réarmer ?', "L'exécution des ordres (simulés) redeviendra possible.", 'Réarmer', k.killSwitchOff)}
            testID="kill-reset"
            style={{ marginTop: 10 }}
          />
        </Card>
      ) : (
        <Button
          title="⛔ ARRÊT D'URGENCE"
          color={colors.red}
          onPress={() =>
            confirmFr(
              "Arrêt d'urgence",
              "Stopper toute exécution et annuler les ordres en attente ? Il restera actif jusqu'à réarmement manuel.",
              'Arrêter',
              k.killSwitchOn,
            )
          }
          testID="kill-switch"
        />
      )}

      <Card>
        <View style={styles.orderHead}>
          <Text style={styles.cardTitle}>Solde Kraken (simulé)</Text>
          <Text style={styles.bold}>{fmtEur(val.totalEur)}</Text>
        </View>
        <Row label="EUR disponible" value={fmtEur(val.cashEur)} />
        {val.positions.map((p) => (
          <Row
            key={p.asset}
            label={`${p.asset} · ${fmtVol(p.qty)}`}
            value={`${fmtEur(p.valueEur)}  (@ ${fmtPrice(p.price)})`}
          />
        ))}
        <Text style={styles.muted}>
          Prix : {sources.map((s) => SOURCE_LABEL[s]).join(', ') || 'chargement…'} · Capital de départ {fmtEur(PAPER_START_EUR, 0)}
        </Text>
        {k.priceErrors.length ? <Text style={styles.reason}>{k.priceErrors.join(' · ')}</Text> : null}
        <View style={{ marginTop: 8 }}>
          <Row label="Utilisé aujourd'hui" value={`${fmtEur(usage.spentEur)} / ${fmtEur(state.limits.maxPerDayEur)}`} />
          <Row label="Ordres aujourd'hui" value={`${usage.count} / ${state.limits.maxOrdersPerDay}`} />
        </View>
      </Card>

      <Card>
        <Text style={styles.cardTitle}>Mode d'exécution</Text>
        <Row label="Confirmation manuelle" value="Activée" valueStyle={{ color: colors.green }} />
        <Row label="Automatique" value="🔒 Verrouillé" valueStyle={{ color: colors.muted }} />
        <Text style={styles.muted}>
          Chaque signal devient un ordre en attente que vous acceptez ou refusez. Le mode automatique reste verrouillé tant que le
          mode simulé n'a pas été validé sur la durée et qu'aucun serveur sécurisé (clés trade-only, sans retrait) n'existe.
        </Text>
      </Card>

      <Card>
        <View style={styles.orderHead}>
          <Text style={styles.cardTitle}>Signaux Crypto Quantum Watch</Text>
          <Pressable
            onPress={async () => {
              setRefreshing(true);
              await k.refresh();
              setRefreshing(false);
            }}
            accessibilityRole="button"
            testID="feed-refresh"
          >
            <Text style={{ color: colors.accent, fontWeight: '700' }}>{refreshing ? '…' : 'Actualiser'}</Text>
          </Pressable>
        </View>
        <Row label="Dernière lecture" value={fmtTime(k.feed.lastOk)} />
        <Row label="Signaux valides / ignorés" value={`${k.feed.received} / ${k.feed.ignored}`} />
        {k.feed.error ? <Text style={styles.reason}>Flux injoignable : {k.feed.error}</Text> : null}
        <Text style={styles.muted}>STRK, ALGO, BTC (paires EUR Kraken). CKB et actifs inconnus ignorés. Lecture toutes les 60 s.</Text>
      </Card>

      <Text style={styles.section}>En attente de confirmation ({pending.length})</Text>
      {pending.length ? (
        pending.map((o) => (
          <OrderRow
            key={o.id}
            o={o}
            onAccept={() => {
              const err = k.accept(o.id);
              if (err) info('Ordre non exécuté', err);
            }}
            onRefuse={() => k.refuse(o.id)}
          />
        ))
      ) : (
        <Text style={styles.muted}>Aucun signal en attente.</Text>
      )}

      <Text style={styles.section}>Exécutés ({executed.length})</Text>
      {executed.length ? executed.slice(0, 30).map((o) => <OrderRow key={o.id} o={o} />) : <Text style={styles.muted}>Aucun ordre exécuté.</Text>}

      <Text style={styles.section}>Refusés / bloqués ({rejected.length})</Text>
      {rejected.length ? rejected.slice(0, 30).map((o) => <OrderRow key={o.id} o={o} />) : <Text style={styles.muted}>Aucun.</Text>}

      <Text style={styles.section}>Limites de risque</Text>
      <Card>
        {LIMIT_KEYS.map((key) => (
          <View key={key} style={styles.limitRow}>
            <Text style={[styles.body, { flex: 1 }]}>{LABELS[key]}</Text>
            <TextInput
              style={styles.input}
              value={draft[key] ?? ''}
              onChangeText={(t) => setDraft((d) => ({ ...d, [key]: t }))}
              keyboardType="decimal-pad"
              testID={`limit-${key}`}
            />
          </View>
        ))}
        <Text style={styles.muted}>
          Vous pouvez baisser les limites librement. Les relever au-dessus de {CONFIRM_ABOVE.maxPerOrderEur} € par ordre ou{' '}
          {CONFIRM_ABOVE.maxPerDayEur} € par jour demande une confirmation explicite.
        </Text>
        <Button title="Enregistrer les limites" onPress={saveLimits} style={{ marginTop: 10 }} testID="save-limits" />
        {msg ? <Text style={[styles.body, { marginTop: 8 }]} testID="limits-msg">{msg}</Text> : null}
      </Card>

      <Button
        title={`Réinitialiser le compte simulé (${fmtEur(PAPER_START_EUR, 0)})`}
        color={colors.border}
        onPress={() => confirmFr('Réinitialiser ?', "Solde, positions et historique simulés seront effacés (limites et arrêt d'urgence conservés).", 'Réinitialiser', k.resetPaper)}
        testID="reset-paper"
      />
      <Text style={styles.footer} selectable>Flux de signaux : {SIGNAL_FEED_URL}</Text>
      <Text style={styles.footer}>Simulation uniquement. Aucune connexion à un compte Kraken. Pas un conseil en investissement.</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  banner: {
    flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 12,
    backgroundColor: 'rgba(245,158,11,0.10)', borderWidth: 1, borderColor: 'rgba(245,158,11,0.4)',
  },
  bannerText: { color: colors.text, flex: 1, fontSize: 13, lineHeight: 18 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8, alignSelf: 'flex-start' },
  badgeText: { fontSize: 11, fontWeight: '800', letterSpacing: 0.3 },
  section: { color: colors.text, fontSize: 18, fontWeight: '700', marginTop: 6 },
  cardTitle: { color: colors.text, fontSize: 16, fontWeight: '700', marginBottom: 6 },
  bold: { color: colors.text, fontWeight: '700' },
  body: { color: colors.text, lineHeight: 20 },
  muted: { color: colors.muted, fontSize: 12, lineHeight: 18 },
  reason: { color: colors.yellow, fontSize: 12, lineHeight: 18, marginTop: 4 },
  order: { backgroundColor: colors.card, borderRadius: 14, padding: 14, borderWidth: 1, borderColor: colors.border, gap: 4 },
  orderHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  limitRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 },
  input: {
    width: 90, backgroundColor: colors.cardAlt, color: colors.text, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 10,
    borderWidth: 1, borderColor: colors.border, textAlign: 'right',
  },
  footer: { color: colors.muted, fontSize: 11, textAlign: 'center' },
});
