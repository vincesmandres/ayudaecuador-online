import crypto from 'node:crypto';
import type { DonationBalances } from './donationBalances.ts';
import {
  balanceQuantity,
  EMERGENCY_ALERT_LABELS,
  EMERGENCY_CATEGORY_LABELS,
  NEED_CATEGORY_LABEL,
  SECTOR_PRIORITY_ORDER,
  type DonationLot,
  type DonationTrackingStatus,
  type DonorActorType,
  type DonorIntentType,
  type EmergencyTypeId,
  type NeedCategory,
  type PreviewCenter,
  type PreviewNeed,
  type PriorityMatchItem,
} from '../src/types/sitedeck.ts';
import { normalizeOntologyText } from '../src/lib/humanitarianOntology.ts';
import { publicCenters } from './centersStore.ts';
import { getActiveValidatedEmergencies } from './editorialStore.ts';
import { getOrCreateShortLink } from './shortLinksStore.ts';
import type { ConsentRecord } from './consent.ts';
import { loadPersisted, savePersisted } from './persistence.ts';

interface InternalDonationLot extends DonationLot {
  private_contact_enc: string;
  consent?: ConsentRecord;
  qr_confirmation?: NonNullable<DonationLot['qr_confirmation']> & {
    receiver_name: string;
    receiver_note: string | null;
    evidence_photo_sha256: string | null;
  };
}

const VALID_TRANSITIONS: Record<DonationTrackingStatus, DonationTrackingStatus[]> = {
  comprometido: ['almacenado', 'en_transito', 'recibido_en_destino'],
  almacenado: ['en_transito', 'recibido_en_destino', 'entregado', 'verificado'],
  en_transito: ['recibido_en_destino', 'almacenado', 'entregado', 'verificado'],
  recibido_en_destino: ['almacenado', 'entregado', 'verificado'],
  entregado: ['verificado'],
  verificado: [],
};

const VALID_CATEGORIES = new Set<NeedCategory>([
  'agua',
  'alimentos',
  'medicina',
  'ropa',
  'voluntarios',
  'logistica',
  'rescate',
  'energia',
  'albergue',
  'saneamiento',
  'salud_mental',
  'conectividad',
  'veterinaria',
]);

const VALID_INTENTS = new Set<DonorIntentType>([
  'donar_bienes',
  'ofrecer_transporte',
  'equipo_rescate',
  'energia_conectividad',
  'voluntariado',
  'cuidado_animal',
]);

const VALID_ACTOR_TYPES = new Set<DonorActorType>(['persona', 'empresa', 'organizacion']);

const ENC_KEY = crypto
  .createHash('sha256')
  .update(process.env.LOPDP_HMAC_KEY?.trim() || 'ephemeral-dev-donations-key')
  .digest();

function encryptPrivateContact(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function getValidatedAlertBoost(
  center: PreviewCenter,
  activeEmergencies: ReturnType<typeof getActiveValidatedEmergencies>,
): { boost: number; label: string | null } {
  let maxBoost = 0;
  let bestLabel: string | null = null;

  for (const em of activeEmergencies) {
    const matchesProvince = em.provinces.some(
      (p) => normalizeOntologyText(p) === normalizeOntologyText(center.province)
    );
    const matchesCategory = center.emergency_types.includes(em.category);
    if (!matchesProvince || !matchesCategory) continue;

    const base =
      em.alert_level === 'roja'
        ? 15
        : em.alert_level === 'naranja'
          ? 12
          : em.alert_level === 'amarilla'
            ? 8
            : em.alert_level === 'blanca'
              ? 5
              : 3;
    if (base > maxBoost) {
      maxBoost = base;
      const status = em.status === 'en_monitoreo' ? 'en monitoreo' : 'validada';
      bestLabel = `${EMERGENCY_ALERT_LABELS[em.alert_level]} ${status}: ${em.title}`;
    }
  }
  return { boost: maxBoost, label: bestLabel };
}

function urgencyRank(urgency?: PreviewNeed['urgency']): number {
  if (urgency === 'critica') return 3;
  if (urgency === 'alta') return 2;
  if (urgency === 'media') return 1;
  return 0;
}

export function normalizeCategory(raw: unknown): NeedCategory {
  const val = String(raw || '').trim().toLowerCase() as NeedCategory;
  return VALID_CATEGORIES.has(val) ? val : 'agua';
}

export function normalizeIntent(raw: unknown): DonorIntentType {
  const val = String(raw || '').trim().toLowerCase() as DonorIntentType;
  return VALID_INTENTS.has(val) ? val : 'donar_bienes';
}

export function normalizeActorType(raw: unknown): DonorActorType {
  const val = String(raw || '').trim().toLowerCase() as DonorActorType;
  return VALID_ACTOR_TYPES.has(val) ? val : 'persona';
}

export function computePriorityMatches(input: {
  balances?: DonationBalances;
  category?: NeedCategory | '';
  province?: string;
  emergency_type?: EmergencyTypeId | '';
  limit?: number;
}, centers: readonly PreviewCenter[] = publicCenters): PriorityMatchItem[] {
  const category = input.category || '';
  const province = normalizeOntologyText(input.province || '');
  const emergencyType = input.emergency_type || '';
  const limit = Math.max(1, Math.min(20, input.limit || 8));

  const results: PriorityMatchItem[] = [];
  const now = Date.now();
  const alerts = getActiveValidatedEmergencies().filter(em =>
    (!emergencyType || em.category === emergencyType) &&
    (!category || !em.recommended_categories.length || em.recommended_categories.includes(category))
  );

  for (const center of centers) {
    if (center.operational_status === 'cerrado_temporal') continue;
    if (province && normalizeOntologyText(center.province) !== province) continue;

    let score = 0;
    const reasons: string[] = [];

    const confirmedAt = Date.parse(center.last_confirmed_at ?? '');
    const validUntil = confirmedAt + (center.ttl_hours ?? 0) * 3_600_000;
    const current = confirmedAt <= now && now < validUntil;
    const matchingNeeds = center.needs.filter(n =>
      current && n.urgency !== 'cubierta' && (!category || n.category === category)
    );

    const sortedNeeds = [...matchingNeeds].sort((a, b) => urgencyRank(b.urgency) - urgencyRank(a.urgency));
    const balance = category ? input.balances?.get(center.slug) : undefined;
    if (balance?.unassigned === 0) continue;
    const bestNeed: PreviewNeed | null = balance && category ? {
      category, item_name: NEED_CATEGORY_LABEL[category], urgency: balance.urgency,
      quantity_needed: `${balanceQuantity(balance.unassigned, balance.unit)} sin compromiso`,
    } : sortedNeeds[0] || null;
    const acceptsCategory = category ? center.accepted_types.includes(category) : true;
    if (!bestNeed && !acceptsCategory) continue;
    if (!current) reasons.push('Confirmar horario, cupo y necesidades antes de salir');
    else if (!bestNeed) reasons.push('Confirmar cantidades con el centro antes de salir');

    if (category) {
      if (bestNeed) {
        score += 35;
        reasons.push(`Necesita ${NEED_CATEGORY_LABEL[category].toLowerCase()}`);
      } else if (acceptsCategory) {
        score += 18;
        reasons.push(`Acepta ${NEED_CATEGORY_LABEL[category].toLowerCase()} en bodega`);
      }
    } else if (bestNeed) {
      score += 20;
    }

    if (bestNeed) {
      if (bestNeed.urgency === 'critica') {
        score += 30;
        reasons.push('Urgencia crítica');
      } else if (bestNeed.urgency === 'alta') {
        score += 20;
        reasons.push('Urgencia alta');
      } else if (bestNeed.urgency === 'media') {
        score += 10;
        reasons.push('Urgencia media');
      }
    }

    if (bestNeed && emergencyType && center.emergency_types.includes(emergencyType)) {
      score += 14;
      reasons.push(`Atiende ${EMERGENCY_CATEGORY_LABELS[emergencyType].toLowerCase()}`);
    }

    if (bestNeed) {
      const alertInfo = getValidatedAlertBoost(center, alerts);
      score += alertInfo.boost;
      if (alertInfo.label) reasons.push(alertInfo.label);
    }

    if (current && center.operational_status === 'activo') {
      score += center.capacity_level === 'alta' ? 18 : 13;
      reasons.push(
        center.capacity_level === 'alta'
          ? 'Activo con alta capacidad de recepción'
          : 'Operativo para recepción'
      );
    } else if (current) {
      score += 4;
      reasons.push('Saturado: confirmar cupo antes de enviar');
    }

    if (province) {
      score += 12;
      reasons.push(`Ubicado en ${center.province}`);
    }

    const cappedScore = Math.min(100, Math.round(score));

    const priorityBand: PriorityMatchItem['priority_band'] =
      cappedScore >= 75 ? 'critica' : cappedScore >= 52 ? 'alta' : 'media';

    results.push({
      center_slug: center.slug,
      center_name: center.name,
      sector: center.sector,
      entity_type: center.entity_type,
      province: center.province,
      canton: center.canton,
      address_line: center.address_line,
      operating_hours: center.operating_hours,
      operational_status: center.operational_status,
      capacity_level: center.capacity_level,
      // Direct institutional/personal phones are hidden publicly to prevent fraud; use internal verified messaging.
      public_phone: undefined,
      emergency_types: center.emergency_types,
      matched_need: bestNeed,
      balance,
      priority_score: cappedScore,
      priority_band: priorityBand,
      reasons: Array.from(new Set(reasons)).slice(0, 4),
    });
  }

  return results
    .sort((a, b) => {
      const rankDiff = (SECTOR_PRIORITY_ORDER[a.sector] ?? 9) - (SECTOR_PRIORITY_ORDER[b.sector] ?? 9);
      if (Math.abs(b.priority_score - a.priority_score) <= 6 && rankDiff !== 0) return rankDiff;
      return b.priority_score - a.priority_score || rankDiff || a.center_name.localeCompare(b.center_name);
    })
    .slice(0, limit);
}

const lotsStore: InternalDonationLot[] = [];

const QR_HISTORY_NOTE = 'Recepción registrada por QR.';

function toTeamLot(lot: InternalDonationLot): DonationLot {
  const { private_contact_enc: _hidden, consent: _consent, ...rest } = lot;
  return rest;
}

function toPublicLot(lot: InternalDonationLot): DonationLot {
  const { qr_confirmation: qr, ...pub } = toTeamLot(lot);
  // Las instantáneas anteriores incluían el nombre y la nota dentro del historial.
  const history = pub.history.map(entry => entry.note?.startsWith('Recepción confirmada por QR por ')
    ? { ...entry, note: QR_HISTORY_NOTE } : entry);
  const open = { ...pub, history, donor_name: lot.donor_public ? lot.donor_name : 'Anónimo' };
  if (!qr) return open;
  const { confirmed_at, has_signature, source_mode } = qr;
  return { ...open, qr_confirmation: { confirmed_at, has_signature, source_mode } };
}

export function listPublicDonationLots(filters?: {
  status?: string;
  category?: string;
  q?: string;
  /** De qué centros se ve todo. De los demás, solo lo que el centro ya confirmó, sin nombres salvo permiso. */
  team?: (centerSlug: string) => boolean;
}): DonationLot[] {
  const st = (filters?.status || '').trim().toLowerCase();
  const cat = (filters?.category || '').trim().toLowerCase();
  const q = (filters?.q || '').trim().toLowerCase();

  return lotsStore
    .filter((lot) => {
      const team = filters?.team?.(lot.target_center_slug);
      if (!team && lot.status === 'comprometido') return false;
      if (st && lot.status !== st) return false;
      if (cat && lot.category !== cat) return false;
      if (q) {
        const hay = `${lot.folio} ${team || lot.donor_public ? lot.donor_name : ''} ${lot.item_description} ${lot.target_center_name} ${lot.target_province}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((lot) => (filters?.team?.(lot.target_center_slug) ? toTeamLot(lot) : toPublicLot(lot)));
}

export function getPublicDonationLot(folio: string): DonationLot | null {
  const clean = folio.trim().toUpperCase();
  const found = lotsStore.find((l) => l.folio === clean);
  return found ? toPublicLot(found) : null;
}

export function createDonationLot(input: {
  balances?: DonationBalances;
  actor_type: DonorActorType;
  donor_name: string;
  donor_public?: boolean;
  donor_contact: string;
  consent?: ConsentRecord;
  intent: DonorIntentType;
  category: NeedCategory;
  item_description: string;
  quantity: string;
  origin_province: string;
  target_center_slug: string;
}): DonationLot | { error: string } {
  const center = publicCenters.find((c) => c.slug === input.target_center_slug);
  if (!center) {
    return { error: 'La entidad destino seleccionada no está en el directorio verificado.' };
  }
  if (center.operational_status === 'cerrado_temporal') {
    return { error: 'Ese centro está cerrado por ahora. Elige otro.' };
  }

  const [matchInfo] = computePriorityMatches({
    category: input.category,
    balances: input.balances,
    province: center.province,
  }, [center]);
  const priorityScore = matchInfo?.priority_score ?? 60;
  const priorityReason =
    matchInfo?.reasons.slice(0, 3).join(' · ') ||
    `Entidad verificada en ${center.province}`;

  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const code = crypto.randomBytes(2).toString('hex').toUpperCase();
  const folio = `DON-EC-${datePart}-${code}`;
  const now = new Date().toISOString();

  const shortLink = getOrCreateShortLink({
    kind: 'donation_lot',
    target_key: folio,
    label: `Lote ${folio} → ${center.name}`,
    canonical_path: `/#lote-${encodeURIComponent(folio)}`,
    actor_role: input.actor_type,
    preferred_code: `lot-${folio}`,
  });

  const record: InternalDonationLot = {
    folio,
    actor_type: input.actor_type,
    donor_name: input.donor_name || 'Anónimo',
    donor_public: input.donor_public === true && !!input.donor_name,
    intent: input.intent,
    category: input.category,
    item_description: input.item_description,
    quantity: input.quantity,
    origin_province: input.origin_province,
    target_center_slug: center.slug,
    target_center_name: center.name,
    target_province: center.province,
    priority_score: priorityScore,
    priority_reason: priorityReason,
    status: 'comprometido',
    short_url: `/r/${shortLink.code}`,
    created_at: now,
    updated_at: now,
    private_contact_enc: encryptPrivateContact(input.donor_contact),
    consent: input.consent,
    history: [
      {
        status: 'comprometido',
        timestamp: now,
        note: `Compromiso registrado (${priorityReason}).`,
      },
    ],
  };

  lotsStore.unshift(record);
  persistDonationsState();
  return toPublicLot(record);
}

export function transitionDonationStatus(
  folio: string,
  nextStatus: DonationTrackingStatus,
  note?: string
): { lot?: DonationLot; error?: string; statusCode?: number } {
  const clean = folio.trim().toUpperCase();
  const lot = lotsStore.find((l) => l.folio === clean);
  if (!lot) {
    return { error: 'Folio de donación no encontrado.', statusCode: 404 };
  }
  const allowed = VALID_TRANSITIONS[lot.status] || [];
  if (!allowed.includes(nextStatus)) {
    return {
      error: `No se puede pasar directamente de "${lot.status}" a "${nextStatus}".`,
      statusCode: 422,
    };
  }

  const previousStatus = lot.status;
  const previousUpdatedAt = lot.updated_at;
  const previousHistory = lot.history;
  const now = new Date().toISOString();
  lot.status = nextStatus;
  lot.updated_at = now;
  lot.history = [...lot.history, {
    status: nextStatus,
    timestamp: now,
    note: note?.trim().slice(0, 200) || `Estado actualizado a ${nextStatus.replace(/_/g, ' ')}.`,
  }];
  if (!persistDonationsState()) {
    lot.status = previousStatus;
    lot.updated_at = previousUpdatedAt;
    lot.history = previousHistory;
    return { error: 'No se pudo guardar el estado del lote. Vuelve a intentarlo.', statusCode: 503 };
  }

  return { lot: toPublicLot(lot) };
}

export function buildDonationQrShortUrl(folio: string, shortUrl: string): void {
  const lot = lotsStore.find((l) => l.folio === folio.trim().toUpperCase());
  if (lot && shortUrl) {
    lot.short_url = shortUrl;
    persistDonationsState();
  }
}

const qrIdempotencyMap = new Map<string, string>();

interface DonationsPersistedState {
  lots: InternalDonationLot[];
  qr_idempotency: Array<[string, string]>;
}

function persistDonationsState(): boolean {
  return savePersisted<DonationsPersistedState>('donations', {
    lots: lotsStore,
    qr_idempotency: Array.from(qrIdempotencyMap.entries()),
  });
}

const savedDonations = loadPersisted<DonationsPersistedState>('donations');
if (savedDonations) {
  if (Array.isArray(savedDonations.lots)) {
    for (const lot of savedDonations.lots) {
      if (lot && typeof lot.folio === 'string') lotsStore.push(lot);
    }
  }
  if (Array.isArray(savedDonations.qr_idempotency)) {
    for (const entry of savedDonations.qr_idempotency) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
        qrIdempotencyMap.set(entry[0], entry[1]);
      }
    }
  }
}

export function confirmDonationByQr(input: {
  folio: string;
  receiver_name: string;
  receiver_note?: string;
  signature_data_url?: string | null;
  evidence_photo_sha256?: string | null;
  source_mode: 'online' | 'offline_sync';
  idempotency_key?: string | null;
}): { lot?: DonationLot; deduplicated?: boolean; error?: string; statusCode?: number } {
  const clean = input.folio.trim().toUpperCase();
  const key = input.idempotency_key?.trim() || null;
  if (key && qrIdempotencyMap.has(key)) {
    const prevFolio = qrIdempotencyMap.get(key) as string;
    if (prevFolio !== clean) {
      return { error: 'La clave de confirmación pertenece a otro folio.', statusCode: 409 };
    }
    const prevLot = lotsStore.find((l) => l.folio === prevFolio);
    if (prevLot) return { lot: toPublicLot(prevLot), deduplicated: true };
  }

  const index = lotsStore.findIndex((l) => l.folio === clean);
  const lot = lotsStore[index];
  if (!lot) {
    return { error: 'Folio QR no encontrado en el registro de entregas.', statusCode: 404 };
  }
  // Un segundo dispositivo puede reenviar el mismo recibo con una clave nueva.
  if (lot.qr_confirmation) return { lot: toPublicLot(lot), deduplicated: true };

  const now = new Date().toISOString();
  const safeReceiver = input.receiver_name.trim().slice(0, 100);
  const safeNote = input.receiver_note?.trim().slice(0, 240) || null;
  const validSignature =
    typeof input.signature_data_url === 'string' &&
    input.signature_data_url.startsWith('data:image/png;base64,') &&
    input.signature_data_url.length <= 65_000;
  const cleanHash =
    input.evidence_photo_sha256 && /^[a-f0-9]{16,64}$/i.test(input.evidence_photo_sha256.trim())
      ? input.evidence_photo_sha256.trim().toLowerCase()
      : null;

  // La recepción en bodega es distinta de la distribución final. Un QR tardío
  // tampoco debe hacer retroceder un lote ya entregado o verificado.
  const received: InternalDonationLot = {
    ...lot,
    updated_at: now,
    qr_confirmation: {
      confirmed_at: now,
      receiver_name: safeReceiver,
      receiver_note: safeNote,
      has_signature: validSignature,
      evidence_photo_sha256: cleanHash,
      source_mode: input.source_mode,
    },
  };
  if (VALID_TRANSITIONS[lot.status].includes('recibido_en_destino')) {
    received.status = 'recibido_en_destino';
    received.history = [...lot.history, { status: received.status, timestamp: now, note: QR_HISTORY_NOTE }];
  }

  lotsStore[index] = received;
  if (key) qrIdempotencyMap.set(key, lot.folio);
  if (!persistDonationsState()) {
    lotsStore[index] = lot;
    if (key) qrIdempotencyMap.delete(key);
    return { error: 'No se pudo guardar la recepción. Vuelve a intentarlo.', statusCode: 503 };
  }
  return { lot: toPublicLot(received), deduplicated: false };
}
