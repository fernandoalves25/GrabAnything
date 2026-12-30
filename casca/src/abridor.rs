//! Abre o programa sem terminal e garante uma cópia só.
//!
//! Abrir de novo com ele já aberto não abre outro: pede ao que está aberto para mostrar as
//! janelas (ou abrir o navegador, se ele estiver fechado).

use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;

use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

use crate::comum::{self, aviso, largo};

const WM_MOSTRAR: u32 = WM_APP + 7;
const WM_SAIU: u32 = WM_APP + 8;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
const TITULO: &str = "GrabAnything";

static ENTRADA: Mutex<Option<ChildStdin>> = Mutex::new(None);

pub struct Lugar {
    /// Onde estão download.js e lib/
    pub app: PathBuf,
    /// Onde ficam ajustes, downloads e perfil do navegador. None: o padrão do programa (app)
    pub dados: Option<PathBuf>,
    pub node: PathBuf,
}

/// Pacote pronto: `grabanything.exe`, `app\` e `runtime\node.exe` lado a lado, e os dados da pessoa
/// ao lado do exe. Em desenvolvimento o exe fica em `casca\target\...`, e o app é a pasta
/// acima que tem o download.js.
pub fn achar() -> Option<Lugar> {
    let exe = std::env::current_exe().ok()?;
    let pasta = exe.parent()?.to_path_buf();
    let empacotado = pasta.join("app");
    let (app, dados) = if empacotado.join("download.js").is_file() {
        (empacotado, Some(pasta.clone()))
    } else {
        (pasta.ancestors().find(|p| p.join("download.js").is_file())?.to_path_buf(), None)
    };
    let proprio = [pasta.join("runtime").join("node.exe"), app.join("runtime").join("node.exe")]
        .into_iter()
        .find(|p| p.is_file());
    Some(Lugar { node: proprio.unwrap_or_else(|| PathBuf::from("node")), app, dados })
}

/// Uma cópia por pasta de dados: duas pastas diferentes são dois programas, de propósito.
fn nome_unico(lugar: &Lugar) -> String {
    let base = std::env::var_os("ASTALA_DATA_DIR")
        .map(PathBuf::from)
        .or_else(|| lugar.dados.clone())
        .unwrap_or_else(|| lugar.app.clone());
    let mut h: u64 = 0xcbf29ce484222325;
    for b in base.to_string_lossy().to_lowercase().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("Local\\GrabAnything-{h:016x}")
}

fn preparar(lugar: &Lugar, script: &str, args: &[String]) -> Command {
    let mut c = Command::new(&lugar.node);
    c.arg(script).args(args).current_dir(&lugar.app);
    if let Some(d) = &lugar.dados {
        if std::env::var_os("ASTALA_DATA_DIR").is_none() {
            c.env("ASTALA_DATA_DIR", d);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        c.env("ASTALA_EXE", exe);
    }
    c
}

fn sem_node(lugar: &Lugar, e: &std::io::Error) {
    if e.kind() == std::io::ErrorKind::NotFound {
        aviso(TITULO, "Não encontrei o Node.js.\n\nBaixe o pacote completo na página de Releases do projeto (já vem com tudo) ou instale o Node.js 18 ou mais novo em nodejs.org.", true);
    } else {
        aviso(TITULO, &format!("Não consegui abrir {}:\n{e}", lugar.node.display()), true);
    }
}

unsafe extern "system" fn tratar(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_MOSTRAR => {
            if let Ok(mut e) = ENTRADA.lock() {
                if let Some(s) = e.as_mut() {
                    let _ = s.write_all(b"mostrar\n").and_then(|_| s.flush());
                }
            }
            0
        }
        WM_SAIU => {
            PostQuitMessage(w as i32);
            0
        }
        _ => DefWindowProcW(h, m, w, l),
    }
}

fn esperar(mut filho: Child, janela: HWND) -> std::thread::JoinHandle<i32> {
    let alvo = janela as isize;
    std::thread::spawn(move || {
        let codigo = filho.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        unsafe { PostMessageW(alvo as HWND, WM_SAIU, codigo as usize, 0) };
        codigo
    })
}

/// O programa normal. `terminal`: com uma janela de terminal mostrando as mensagens.
pub fn rodar(terminal: bool, args: Vec<String>) -> i32 {
    let Some(lugar) = achar() else {
        aviso(TITULO, "Não encontrei os arquivos do programa (download.js) ao lado do grabanything.exe.", true);
        return 2;
    };
    let nome = nome_unico(&lugar);
    let n = largo(&nome);
    unsafe {
        let trava = CreateMutexW(std::ptr::null(), 0, n.as_ptr());
        if !trava.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
            let classe = largo("GrabAnythingAbridor");
            let aberto = FindWindowW(classe.as_ptr(), n.as_ptr());
            if aberto.is_null() {
                aviso(TITULO, "O GrabAnything já está aberto. Use o ícone na bandeja, perto do relógio.", false);
            } else {
                PostMessageW(aberto, WM_MOSTRAR, 0, 0);
            }
            return 0;
        }
    }

    let janela = comum::janela_invisivel("GrabAnythingAbridor", &nome, tratar);
    let mut c = preparar(&lugar, "download.js", &args);
    c.env("ASTALA_ABRIDOR", "1").stdin(Stdio::piped());
    if terminal {
        c.creation_flags(CREATE_NEW_CONSOLE);
    } else {
        c.creation_flags(CREATE_NO_WINDOW).stdout(Stdio::null()).stderr(Stdio::null());
    }
    let mut filho = match c.spawn() {
        Ok(f) => f,
        Err(e) => {
            sem_node(&lugar, &e);
            return 2;
        }
    };
    *ENTRADA.lock().unwrap() = filho.stdin.take();
    let fim = esperar(filho, janela);
    comum::rodar_mensagens();
    let codigo = fim.join().unwrap_or(1);
    if codigo != 0 {
        let log = lugar.dados.as_deref().unwrap_or(&lugar.app).join("logs").join("app.log");
        aviso(TITULO, &format!(
            "O GrabAnything encerrou com erro (código {codigo}).\n\nDetalhes em {}\nPara ver as mensagens na tela, abra pelo terminal: grabanything.exe --terminal",
            log.display()
        ), true);
    }
    codigo
}

/// Página de treino dos atalhos de pânico. Não precisa de cópia única.
pub fn treino() -> i32 {
    let Some(lugar) = achar() else { return 2 };
    let mut c = preparar(&lugar, "treino.js", &[]);
    c.creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    match c.spawn() {
        Ok(mut f) => f.wait().ok().and_then(|s| s.code()).unwrap_or(1),
        Err(e) => {
            sem_node(&lugar, &e);
            2
        }
    }
}

