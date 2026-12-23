import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { curatorTokenHeader, startTestServer, teamHeaders, TEST_ADMIN_TOKEN, type StartedServer } from './helpers.ts';

const sample = {
  actor_type: 'organizacion',
  donor_name: 'Organización ficticia',
  donor_contact: 'prueba@example.invalid',
  intent: 'donar_bienes',
  category: 'agua',
  item_description: 'Agua embotellada de prueba',
  quantity: '20 cajas',
  origin_province: 'Pichincha',
  target_center_slug: 'mtdh-pichincha-quito-norte',
};

test('una recepción conserva un único evento al reenviar el QR tras reiniciar', {
  timeout: 60_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ayudaec-qr-reinicio-'));
  const env = {
    PERSISTENCE_DIR: dir,
    PERSISTENCE_DISABLED: '0',
    LOPDP_HMAC_KEY: randomUUID(),
    RECEIPT_SIGNING_KEY: randomUUID(),
    PHASE2_CONTACT_KEY: randomUUID(),
    REDIR_API_KEY: '',
    REDIR_OAUTH_ACCESS_TOKEN: '',
    PUBLIC_APP_ORIGIN: '',
  };
  const key = randomUUID();
  let server: StartedServer | undefined;

  async function confirm(baseUrl: string, folio: string, requestKey = key) {
    const res = await fetch(baseUrl + '/api/v1/donations/' + encodeURIComponent(folio) + '/confirm-qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': requestKey, ...teamHeaders('coordinator') },
      body: JSON.stringify({
        receiver_name: 'Bodega de prueba', receiver_note: 'Nota privada de prueba',
        evidence_photo_sha256: 'abcd'.repeat(16), source_mode: 'offline_sync',
      }),
    });
    assert.equal(res.status, 200, 'El servidor debe reconocer el lote y aceptar la recepción');
    return res.json() as Promise<{
      message: string;
      deduplicated: boolean;
      donation: {
        folio: string;
        status: string;
        history: Array<{ status: string }>;
        qr_confirmation: { confirmed_at: string };
      };
    }>;
  }

  try {
    server = await startTestServer(env);
    const res = await fetch(server.baseUrl + '/api/v1/donations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sample),
    });
    assert.equal(res.status, 201);
    const { donation } = (await res.json()) as { donation: { folio: string; short_url: string } };
    assert.match(donation.short_url, /^\/r\//);
    // Simular una escritura fallida sin cambiar permisos ni perder la instantánea anterior.
    const snapshot = join(dir, 'donations.json');
    await rename(snapshot, snapshot + '.before');
    await mkdir(snapshot);
    const failed = await fetch(server.baseUrl + '/api/v1/donations/' + donation.folio + '/confirm-qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...teamHeaders('coordinator') },
      body: JSON.stringify({ receiver_name: 'Bodega de prueba' }),
    });
    assert.equal(failed.status, 503);
    const state = await (await fetch(server.baseUrl + '/api/v1/donations', { headers: teamHeaders('coordinator') })).json();
    assert.equal(state.donations[0].status, 'comprometido');
    assert.equal(state.donations[0].qr_confirmation, undefined);
    assert.equal(state.donations[0].history.length, 1);
    await rmdir(snapshot);
    await rename(snapshot + '.before', snapshot);
    const first = await confirm(server.baseUrl, donation.folio);
    assert.equal(first.deduplicated, false);
    assert.match(first.message, /Recepción .* registrada por QR/);
    assert.equal(first.donation.status, 'recibido_en_destino');
    assert.ok(first.donation.qr_confirmation.confirmed_at);
    const privateData = /Bodega de prueba|Nota privada de prueba|abcdabcd|receiver_name|receiver_note|evidence_photo_sha256/;
    assert.doesNotMatch(JSON.stringify(first), privateData);

    // La bodega pierde la respuesta. Al reconectarse reenvía la misma operación.
    await server.stop();
    // Las versiones anteriores interpolaban datos del receptor en el historial público.
    const saved = JSON.parse(await readFile(snapshot, 'utf8'));
    assert.equal(saved.data.lots[0].qr_confirmation.receiver_name, 'Bodega de prueba');
    saved.data.lots[0].history.at(-1).note = 'Recepción confirmada por QR por Bodega de prueba — Nota privada de prueba.';
    await writeFile(snapshot, JSON.stringify(saved));
    server = await startTestServer(env);
    const retry = await confirm(server.baseUrl, donation.folio);
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.donation.folio, donation.folio);
    assert.equal(retry.donation.status, 'recibido_en_destino');
    assert.deepEqual(retry.donation.qr_confirmation, first.donation.qr_confirmation);
    assert.deepEqual(retry.donation.history, first.donation.history);
    assert.equal(retry.donation.history.filter(event => event.status === 'recibido_en_destino').length, 1);
    const open = await (await fetch(server.baseUrl + '/api/v1/donations')).text();
    assert.match(open, new RegExp(donation.folio));
    assert.doesNotMatch(open, privateData);
    const team = await (await fetch(server.baseUrl + '/api/v1/donations', { headers: teamHeaders('coordinator') })).json();
    assert.equal(team.donations[0].qr_confirmation.receiver_name, 'Bodega de prueba');

    // Dos teléfonos pueden enviar la misma recepción con claves distintas.
    const anotherDevice = await confirm(server.baseUrl, donation.folio, randomUUID());
    assert.equal(anotherDevice.deduplicated, true);
    assert.deepEqual(anotherDevice.donation.qr_confirmation, first.donation.qr_confirmation);
    assert.deepEqual(anotherDevice.donation.history, first.donation.history);

    const delivered = await fetch(server.baseUrl + '/api/v1/donations/' + donation.folio + '/status', {
      method: 'PATCH',
      headers: curatorTokenHeader(TEST_ADMIN_TOKEN),
      body: JSON.stringify({ status: 'entregado' }),
    });
    assert.equal(delivered.status, 200);
    const late = await confirm(server.baseUrl, donation.folio, randomUUID());
    assert.equal(late.donation.status, 'entregado');
    assert.equal(late.donation.history.length, 3);
    assert.doesNotMatch(JSON.stringify(late), privateData);

    const conflict = await fetch(server.baseUrl + '/api/v1/donations/DON-EC-20000101-AAAA/confirm-qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...teamHeaders('coordinator') },
      body: JSON.stringify({ receiver_name: 'Otra bodega' }),
    });
    assert.equal(conflict.status, 409);
    assert.equal('donation' in await conflict.json(), false);

    const link = await fetch(server.baseUrl + donation.short_url, { redirect: 'manual' });
    assert.equal(link.status, 302);
    const location = link.headers.get('location');
    assert.ok(location);
    assert.equal(new URL(location, server.baseUrl).hash, '#lote-' + donation.folio);
  } finally {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('un cambio de estado no se confirma si la persistencia falla', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ayudaec-donation-status-'));
  const env = {
    PERSISTENCE_DIR: dir,
    PERSISTENCE_DISABLED: '0',
    LOPDP_HMAC_KEY: randomUUID(),
    RECEIPT_SIGNING_KEY: randomUUID(),
    PHASE2_CONTACT_KEY: randomUUID(),
  };
  let server: StartedServer | undefined;
  try {
    server = await startTestServer(env);
    const createdResponse = await fetch(server.baseUrl + '/api/v1/donations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sample),
    });
    assert.equal(createdResponse.status, 201);
    const { donation: created } = await createdResponse.json() as {
      donation: { folio: string; updated_at: string };
    };

    const snapshot = join(dir, 'donations.json');
    await rename(snapshot, snapshot + '.before');
    await mkdir(snapshot);

    const failed = await fetch(server.baseUrl + '/api/v1/donations/' + created.folio + '/status', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...teamHeaders('coordinator') },
      body: JSON.stringify({ status: 'almacenado', note: 'Cambio sintético' }),
    });
    assert.equal(failed.status, 503);

    const afterFailure = await fetch(server.baseUrl + '/api/v1/donations', {
      headers: teamHeaders('coordinator'),
    }).then(res => res.json()) as { donations: Array<Record<string, any>> };
    assert.equal(afterFailure.donations[0].status, 'comprometido');
    assert.equal(afterFailure.donations[0].updated_at, created.updated_at);
    assert.equal(afterFailure.donations[0].history.length, 1);

    await rmdir(snapshot);
    await rename(snapshot + '.before', snapshot);
    await server.stop();
    server = await startTestServer(env);

    const afterRestart = await fetch(server.baseUrl + '/api/v1/donations', {
      headers: teamHeaders('coordinator'),
    }).then(res => res.json()) as { donations: Array<Record<string, any>> };
    assert.equal(afterRestart.donations[0].status, 'comprometido');
    assert.equal(afterRestart.donations[0].history.length, 1);

    const retry = await fetch(server.baseUrl + '/api/v1/donations/' + created.folio + '/status', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...teamHeaders('coordinator') },
      body: JSON.stringify({ status: 'almacenado', note: 'Reintento sintético' }),
    });
    assert.equal(retry.status, 200);
    const retried = (await retry.json()).donation as Record<string, any>;
    assert.equal(retried.status, 'almacenado');
    assert.equal(retried.history.length, 2);
  } finally {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('la primera lectura tardía respeta el estado logístico y la verificación independiente', async t => {
  const server = await startTestServer({
    PERSISTENCE_DISABLED: '1', REDIR_API_KEY: '', REDIR_OAUTH_ACCESS_TOKEN: '',
  });
  t.after(() => server.stop());
  const url = server.baseUrl + '/api/v1/donations';
  for (const path of [
    ['almacenado'], ['en_transito'], ['recibido_en_destino'],
    ['recibido_en_destino', 'entregado'], ['recibido_en_destino', 'entregado', 'verificado'],
  ]) {
    const created = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sample),
    });
    assert.equal(created.status, 201);
    const { donation } = await created.json();
    const lot = url + '/' + donation.folio;
    for (const status of path) {
      const step = await fetch(lot + '/status', {
        method: 'PATCH', headers: curatorTokenHeader(TEST_ADMIN_TOKEN), body: JSON.stringify({ status }),
      });
      assert.equal(step.status, 200, status);
    }
    const received = await fetch(lot + '/confirm-qr', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...teamHeaders('coordinator') },
      body: JSON.stringify({ receiver_name: 'Turno de prueba' }),
    });
    assert.equal(received.status, 200);
    const record = (await received.json()).donation;
    const expected = path.includes('recibido_en_destino') ? path : [...path, 'recibido_en_destino'];
    assert.equal(record.status, expected.at(-1));
    assert.deepEqual(record.history.map((entry: { status: string }) => entry.status), ['comprometido', ...expected]);
    assert.ok(record.qr_confirmation.confirmed_at);
  }
});
