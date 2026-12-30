//! Peças que os três modos usam: texto para a API do Windows, janela invisível que recebe
//! mensagens, e ordens chegando pela entrada padrão.

use std::collections::VecDeque;
use std::io::{BufRead, Write};
use std::sync::Mutex;

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// Uma linha nova chegou pela entrada.
pub const WM_LINHA: u32 = WM_APP + 1;
/// A entrada fechou: quem nos abriu saiu ou caiu.
pub const WM_FIM: u32 = WM_APP + 2;

pub fn largo(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Copia para um campo de tamanho fixo, cortando se não couber.
pub fn copiar_largo(destino: &mut [u16], s: &str) {
    let mut n = 0;
    for c in s.encode_utf16() {
        if n + 1 >= destino.len() {
            break;
        }
        destino[n] = c;
        n += 1;
    }
    destino[n] = 0;
}

/// Responde ao programa. Se ele já caiu, não há a quem dizer, e o resto do trabalho continua.
pub fn diga(s: &str) {
    let mut saida = std::io::stdout().lock();
    let _ = writeln!(saida, "{s}");
    let _ = saida.flush();
}

static LINHAS: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

pub fn proxima_linha() -> Option<String> {
    LINHAS.lock().ok()?.pop_front()
}

/// Lê a entrada noutra linha de execução e avisa a janela a cada linha, e quando ela fechar.
pub fn ouvir_entrada(janela: HWND) {
    let alvo = janela as isize;
    std::thread::spawn(move || {
        let entrada = std::io::stdin();
        for linha in entrada.lock().lines() {
            let Ok(linha) = linha else { break };
            if let Ok(mut fila) = LINHAS.lock() {
                fila.push_back(linha.trim_end().to_string());
            }
            unsafe { PostMessageW(alvo as HWND, WM_LINHA, 0, 0) };
        }
        unsafe { PostMessageW(alvo as HWND, WM_FIM, 0, 0) };
    });
}

pub type Tratador = unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT;

/// Janela de nível superior que nunca aparece. Não serve `HWND_MESSAGE`: essas não recebem
/// o aviso de que a barra de tarefas foi recriada.
pub fn janela_invisivel(classe: &str, titulo: &str, tratador: Tratador) -> HWND {
    unsafe {
        let instancia = GetModuleHandleW(std::ptr::null());
        let nome = largo(classe);
        let mut wc: WNDCLASSW = std::mem::zeroed();
        wc.lpfnWndProc = Some(tratador);
        wc.hInstance = instancia;
        wc.lpszClassName = nome.as_ptr();
        RegisterClassW(&wc);
        let t = largo(titulo);
        CreateWindowExW(
            WS_EX_TOOLWINDOW,
            nome.as_ptr(),
            t.as_ptr(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            instancia,
            std::ptr::null(),
        )
    }
}

pub fn rodar_mensagens() {
    unsafe {
        let mut m: MSG = std::mem::zeroed();
        while GetMessageW(&mut m, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
}

pub fn aviso(titulo: &str, texto: &str, erro: bool) {
    let (t, x) = (largo(titulo), largo(texto));
    let icone = if erro { MB_ICONWARNING } else { MB_ICONINFORMATION };
    unsafe { MessageBoxW(std::ptr::null_mut(), x.as_ptr(), t.as_ptr(), MB_OK | icone | MB_SETFOREGROUND) };
}
