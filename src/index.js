import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

const ROOT = process.cwd();
const AUTH_DIR = path.join(ROOT, "auth");
const DATA_DIR = path.join(ROOT, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const MIN_INTERVAL_MINUTES = 30;
const GROUP_GAP_MS = 5_000;
const logger = pino({ level: "silent" });

const defaultState = {
  message: "",
  intervalMinutes: 30,
  selectedGroups: [],
  active: false,
  nextRunAt: null,
  inProgress: null,
  lastCompletedAt: null
};

let state = { ...defaultState };
let socket = null;
let connected = false;
let reconnecting = false;
let schedulerTimer = null;
let shuttingDown = false;

async function ensureFolders() {
  await fs.mkdir(AUTH_DIR, { recursive: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function saveState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temp = STATE_FILE + ".tmp";
  await fs.writeFile(temp, JSON.stringify(state, null, 2), "utf8");
  await fs.rename(temp, STATE_FILE);
}

async function loadState() {
  try {
    const parsed = JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
    state = {
      ...defaultState,
      ...parsed,
      selectedGroups: Array.isArray(parsed.selectedGroups) ? [...new Set(parsed.selectedGroups)] : []
    };
    const minutes = Number(state.intervalMinutes);
    state.intervalMinutes = Number.isFinite(minutes)
      ? Math.max(MIN_INTERVAL_MINUTES, Math.floor(minutes))
      : MIN_INTERVAL_MINUTES;
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Não consegui ler data/state.json. Vou manter uma configuração nova.", error.message);
    }
    await saveState();
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const groupJid = (id) => String(id || "").trim();

function showHelp() {
  console.log(`
COMANDOS DO DIVULGACOES
/grupos                 Lista grupos e IDs
/adicionar ID           Autoriza um grupo
/remover ID             Remove um grupo autorizado
/selecionados           Mostra os grupos autorizados
/mensagem TEXTO         Define a mensagem única
/intervalo MINUTOS      Define intervalo (mínimo 30)
/iniciar                Inicia as publicações automáticas
/pausar                 Pausa novas rodadas
/status                 Mostra a configuração atual
/teste ID               Envia uma vez para um grupo autorizado
/ajuda                  Mostra esta ajuda
/sair                   Encerra o processo
`);
}

function printStatus() {
  console.log("\n--- STATUS ---");
  console.log("WhatsApp:", connected ? "conectado" : "desconectado");
  console.log("Agendamento:", state.active ? "ATIVO" : "PAUSADO");
  console.log("Intervalo:", state.intervalMinutes, "minutos");
  console.log("Grupos autorizados:", state.selectedGroups.length);
  console.log("Mensagem:", state.message ? state.message : "(não configurada)");
  console.log("Próxima rodada:", state.nextRunAt ? new Date(state.nextRunAt).toLocaleString("pt-BR") : "não agendada");
  console.log("---------------\n");
}

async function listGroups() {
  if (!connected || !socket) {
    console.log("Conecte o WhatsApp primeiro. Quando estiver conectado, use /grupos novamente.");
    return;
  }
  try {
    const groups = await socket.groupFetchAllParticipating();
    const entries = Object.values(groups).sort((a, b) => (a.subject || "").localeCompare(b.subject || ""));
    console.log(`\nGrupos encontrados: ${entries.length}\n`);
    for (const group of entries) {
      console.log(`- ${group.subject || "(sem nome)"}\n  ID: ${group.id}`);
    }
    console.log("\nCopie o ID completo para usar /adicionar ID.\n");
  } catch (error) {
    console.error("Erro ao buscar grupos:", error.message);
  }
}

async function addGroup(id) {
  const jid = groupJid(id);
  if (!jid.endsWith("@g.us")) return console.log("ID inválido. Use o ID completo terminado em @g.us.");
  if (state.selectedGroups.includes(jid)) return console.log("Esse grupo já está autorizado.");
  state.selectedGroups.push(jid);
  await saveState();
  console.log("Grupo autorizado:", jid);
}

async function removeGroup(id) {
  const jid = groupJid(id);
  if (!state.selectedGroups.includes(jid)) return console.log("Esse grupo não está na lista.");
  state.selectedGroups = state.selectedGroups.filter((item) => item !== jid);
  await saveState();
  console.log("Grupo removido da lista:", jid);
}

function scheduleNext(delayMs) {
  clearTimeout(schedulerTimer);
  if (!state.active || shuttingDown) return;
  schedulerTimer = setTimeout(() => runScheduledCycle().catch((error) => {
    console.error("Falha na rodada:", error.message);
    scheduleNext(60_000);
  }), Math.max(0, delayMs));
}

async function runScheduledCycle() {
  if (!state.active || !connected || !socket) {
    if (state.active) scheduleNext(30_000);
    return;
  }
  if (!state.message.trim()) {
    console.log("Agendamento aguardando: configure uma mensagem com /mensagem TEXTO.");
    scheduleNext(30_000);
    return;
  }
  if (state.selectedGroups.length === 0) {
    console.log("Agendamento aguardando: autorize pelo menos um grupo com /adicionar ID.");
    scheduleNext(30_000);
    return;
  }

  if (!state.inProgress) {
    state.inProgress = {
      id: new Date().toISOString(),
      message: state.message,
      groups: [...state.selectedGroups],
      sent: [],
      startedAt: Date.now()
    };
    await saveState();
  }

  const cycle = state.inProgress;
  console.log(`\nIniciando rodada para ${cycle.groups.length} grupo(s).`);
  for (const jid of cycle.groups) {
    if (!state.active || !connected || !socket) {
      console.log("Rodada interrompida. O progresso foi salvo para retomar depois.");
      scheduleNext(30_000);
      return;
    }
    if (cycle.sent.includes(jid)) continue;
    // Confere a autorização atual antes de cada envio; remover um grupo durante a fila o protege.
    if (!state.selectedGroups.includes(jid)) {
      console.log("Ignorando grupo removido da lista:", jid);
      cycle.sent.push(jid);
      await saveState();
      continue;
    }
    try {
      await socket.sendMessage(jid, { text: cycle.message });
      cycle.sent.push(jid);
      await saveState();
      console.log("Publicado em:", jid);
    } catch (error) {
      console.error("Falha ao publicar em", jid, "-", error.message);
      // Não marca como enviado; a rodada tentará novamente após uma pausa.
      scheduleNext(60_000);
      return;
    }
    await sleep(GROUP_GAP_MS);
  }

  state.inProgress = null;
  state.lastCompletedAt = Date.now();
  state.nextRunAt = Date.now() + state.intervalMinutes * 60_000;
  await saveState();
  console.log("Rodada concluída. Próxima em", state.intervalMinutes, "minutos.");
  scheduleNext(state.nextRunAt - Date.now());
}

async function startScheduler() {
  if (!state.message.trim()) return console.log("Defina a mensagem primeiro: /mensagem TEXTO");
  if (state.selectedGroups.length === 0) return console.log("Adicione pelo menos um grupo primeiro: /adicionar ID");
  state.active = true;
  if (!state.inProgress) state.nextRunAt = Date.now();
  await saveState();
  console.log("Agendamento ativado.");
  scheduleNext(state.inProgress ? 0 : Math.max(0, state.nextRunAt - Date.now()));
}

async function pauseScheduler() {
  state.active = false;
  clearTimeout(schedulerTimer);
  await saveState();
  console.log("Agendamento pausado. Nenhuma nova rodada será iniciada.");
}

async function sendTest(id) {
  const jid = groupJid(id);
  if (!connected || !socket) return console.log("WhatsApp ainda não está conectado.");
  if (!state.selectedGroups.includes(jid)) return console.log("Por segurança, o teste só pode ir a um grupo já autorizado.");
  if (!state.message.trim()) return console.log("Configure a mensagem primeiro.");
  try {
    await socket.sendMessage(jid, { text: state.message });
    console.log("Mensagem de teste enviada para:", jid);
  } catch (error) {
    console.error("Falha no teste:", error.message);
  }
}

async function handleCommand(raw) {
  const input = raw.trim();
  if (!input) return;
  const space = input.indexOf(" ");
  const command = (space === -1 ? input : input.slice(0, space)).toLowerCase();
  const arg = space === -1 ? "" : input.slice(space + 1).trim();

  switch (command) {
    case "/ajuda": showHelp(); break;
    case "/grupos": await listGroups(); break;
    case "/adicionar": if (arg) await addGroup(arg); else console.log("Uso: /adicionar ID"); break;
    case "/remover": if (arg) await removeGroup(arg); else console.log("Uso: /remover ID"); break;
    case "/selecionados":
      console.log(state.selectedGroups.length ? state.selectedGroups.join("\n") : "Nenhum grupo autorizado.");
      break;
    case "/mensagem":
      if (!arg) console.log("Uso: /mensagem texto da publicação");
      else { state.message = arg; await saveState(); console.log("Mensagem salva."); }
      break;
    case "/intervalo": {
      const minutes = Number(arg);
      if (!Number.isInteger(minutes) || minutes < MIN_INTERVAL_MINUTES) {
        console.log("O intervalo mínimo é de 30 minutos. Exemplo: /intervalo 60");
        break;
      }
      state.intervalMinutes = minutes;
      if (state.active && !state.inProgress) {
        state.nextRunAt = Date.now() + minutes * 60_000;
        scheduleNext(minutes * 60_000);
      }
      await saveState();
      console.log("Intervalo definido para", minutes, "minutos.");
      break;
    }
    case "/iniciar": await startScheduler(); break;
    case "/pausar": await pauseScheduler(); break;
    case "/status": printStatus(); break;
    case "/teste": if (arg) await sendTest(arg); else console.log("Uso: /teste ID"); break;
    case "/sair":
      shuttingDown = true;
      clearTimeout(schedulerTimer);
      console.log("Encerrando. A sessão do WhatsApp será mantida.");
      process.exit(0);
      break;
    default: console.log("Comando não reconhecido. Digite /ajuda.");
  }
}

async function connectWhatsApp() {
  if (reconnecting || shuttingDown) return;
  reconnecting = true;
  try {
    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();
    socket = makeWASocket({
      version,
      auth: authState,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      browser: ["Divulgacoes", "Chrome", "1.0.0"]
    });

    socket.ev.on("creds.update", saveCreds);
    socket.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        console.log("\nEscaneie este QR Code no WhatsApp > Aparelhos conectados:\n");
        qrcode.generate(qr, { small: true });
      }
      if (connection === "open") {
        connected = true;
        reconnecting = false;
        console.log("\nWhatsApp conectado! Digite /grupos para listar os grupos.\n");
        if (state.active) scheduleNext(state.inProgress ? 0 : Math.max(0, (state.nextRunAt || Date.now()) - Date.now()));
      }
      if (connection === "close") {
        connected = false;
        reconnecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === DisconnectReason.loggedOut) {
          console.error("A sessão foi desconectada pelo WhatsApp. Apague a pasta auth somente se quiser parear novamente.");
          return;
        }
        console.log("Conexão encerrada. Tentando reconectar em 5 segundos...");
        setTimeout(connectWhatsApp, 5_000);
      }
    });
  } catch (error) {
    reconnecting = false;
    console.error("Não foi possível conectar:", error.message);
    setTimeout(connectWhatsApp, 10_000);
  }
}

async function main() {
  await ensureFolders();
  await loadState();
  console.log("================================");
  console.log("       DIVULGACOES");
  console.log(" Publicador de grupos WhatsApp");
  console.log("================================");
  showHelp();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on("line", (line) => handleCommand(line).catch((error) => console.error("Erro:", error.message)));
  rl.on("close", () => { shuttingDown = true; clearTimeout(schedulerTimer); });

  await connectWhatsApp();
  if (state.active) console.log("Agendamento salvo como ativo; aguardando conexão para continuar.");
}

process.on("SIGINT", async () => {
  shuttingDown = true;
  clearTimeout(schedulerTimer);
  await saveState();
  console.log("\nEstado salvo. Até mais!");
  process.exit(0);
});

main().catch((error) => {
  console.error("Erro ao iniciar Divulgacoes:", error);
  process.exit(1);
});
