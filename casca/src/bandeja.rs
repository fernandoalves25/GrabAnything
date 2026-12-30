//! Ícone na bandeja do sistema, com o menu que o programa manda montar.
//!
//! Ordens pela entrada padrão, uma por linha:
//!   `item N 1 Título`  item N do menu (1 = ativo, 0 = cinza)
//!   `sep N`            item N é um separador
//!   `dica Texto`       texto que aparece ao passar o mouse
//!   `icone Caminho`    arquivo .ico no lugar do desenho padrão
//!   `mostrar`          põe o ícone na bandeja
//! Responde `pronto` (o ícone está lá), `erro` e `clique N`. Quando a entrada fecha, tira o
//! ícone e sai: assim não sobra ícone morto até alguém passar o mouse.

use std::cell::RefCell;

use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::UI::Shell::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

use crate::comum::{self, copiar_largo, diga, largo, WM_FIM, WM_LINHA};

const WM_ICONE: u32 = WM_APP + 3;

#[derive(Clone)]
enum Item {
    Texto { titulo: String, ativo: bool },
    Separador,
}

struct Estado {
    janela: HWND,
    itens: Vec<Item>,
    dica: String,
    icone: HICON,
    na_bandeja: bool,
    barra_recriada: u32,
}

thread_local! {
    static E: RefCell<Estado> = RefCell::new(Estado {
        janela: std::ptr::null_mut(), itens: Vec::new(), dica: "GrabAnything".into(),
        icone: std::ptr::null_mut(), na_bandeja: false, barra_recriada: 0,
    });
}

fn com<R>(f: impl FnOnce(&mut Estado) -> R) -> R {
    E.with(|e| f(&mut e.borrow_mut()))
}

/// A seta de download, desenhada em 16×16 e entregue em 32×32 para telas com zoom.
fn desenhar_icone() -> HICON {
    const DESENHO: [&str; 16] = [
        "................",
        "................",
        "......XX........",
        "......XX........",
        "......XX........",
        "......XX........",
        "......XX........",
        "...XXXXXXXX.....",
        "....XXXXXX......",
        ".....XXXX.......",
        "......XX........",
        "................",
        "...XXXXXXXXXX...",
        "...XXXXXXXXXX...",
        "................",
        "................",
    ];
    const LADO: usize = 32;
    let clara = [0xEA, 0x7E, 0x66, 0xFF]; // azul, gravado em BGRA
    let roxa = [0xA2, 0x4B, 0x76, 0xFF];
    let mascara = LADO / 8 * LADO;
    let mut b: Vec<u8> = Vec::with_capacity(40 + LADO * LADO * 4 + mascara);
    let u32le = |b: &mut Vec<u8>, v: u32| b.extend_from_slice(&v.to_le_bytes());
    let u16le = |b: &mut Vec<u8>, v: u16| b.extend_from_slice(&v.to_le_bytes());
    u32le(&mut b, 40);
    u32le(&mut b, LADO as u32);
    u32le(&mut b, (LADO * 2) as u32); // cor + máscara
    u16le(&mut b, 1);
    u16le(&mut b, 32);
    u32le(&mut b, 0);
    u32le(&mut b, (LADO * LADO * 4 + mascara) as u32);
    for _ in 0..4 {
        u32le(&mut b, 0);
    }
    // De baixo para cima, como todo bitmap
    for linha in (0..LADO).rev() {
        let l = DESENHO[linha / 2].as_bytes();
        for coluna in 0..LADO {
            let px = if l[coluna / 2] == b'X' { if linha / 2 < 8 { clara } else { roxa } } else { [0; 4] };
            b.extend_from_slice(&px);
        }
    }
    b.extend(std::iter::repeat(0).take(mascara));
    unsafe { CreateIconFromResourceEx(b.as_ptr(), b.len() as u32, 1, 0x0003_0000, 0, 0, LR_DEFAULTCOLOR) }
}

fn dados(acao: NOTIFY_ICON_MESSAGE) -> bool {
    let (janela, icone, dica) = com(|e| (e.janela, e.icone, e.dica.clone()));
    unsafe {
        let mut d: NOTIFYICONDATAW = std::mem::zeroed();
        d.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        d.hWnd = janela;
        d.uID = 1;
        d.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        d.uCallbackMessage = WM_ICONE;
        d.hIcon = icone;
        copiar_largo(&mut d.szTip, &dica);
        Shell_NotifyIconW(acao, &d) != 0
    }
}

fn por_na_bandeja() {
    let ok = dados(NIM_ADD) || dados(NIM_MODIFY);
    com(|e| e.na_bandeja = ok);
    diga(if ok { "pronto" } else { "erro" });
}

fn abrir_menu() {
    let (janela, itens) = com(|e| (e.janela, e.itens.clone()));
    unsafe {
        let menu = CreatePopupMenu();
        for (i, item) in itens.iter().enumerate() {
            match item {
                Item::Separador => {
                    AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
                }
                Item::Texto { titulo, ativo } => {
                    let t = largo(titulo);
                    AppendMenuW(menu, MF_STRING | if *ativo { MF_ENABLED } else { MF_GRAYED }, i + 1, t.as_ptr());
                }
            }
        }
        let mut p = POINT { x: 0, y: 0 };
        GetCursorPos(&mut p);
        // Sem isto o menu não fecha ao clicar fora dele
        SetForegroundWindow(janela);
        let escolhido = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON | TPM_BOTTOMALIGN, p.x, p.y, 0, janela, std::ptr::null());
        PostMessageW(janela, WM_NULL, 0, 0);
        DestroyMenu(menu);
        if escolhido > 0 {
            diga(&format!("clique {}", escolhido - 1));
        }
    }
}

fn por_item(n: usize, item: Item) {
    com(|e| {
        if e.itens.len() <= n {
            e.itens.resize(n + 1, Item::Separador);
        }
        e.itens[n] = item;
    });
}

fn ordem(l: &str) {
    let (cmd, resto) = l.split_once(' ').unwrap_or((l, ""));
    match cmd {
        "item" => {
            let mut partes = resto.splitn(3, ' ');
            let n = partes.next().and_then(|x| x.parse().ok());
            let ativo = partes.next() == Some("1");
            if let Some(n) = n {
                por_item(n, Item::Texto { titulo: partes.next().unwrap_or("").to_string(), ativo });
            }
        }
        "sep" => {
            if let Ok(n) = resto.trim().parse() {
                por_item(n, Item::Separador);
            }
        }
        "dica" => {
            com(|e| e.dica = resto.to_string());
            if com(|e| e.na_bandeja) {
                dados(NIM_MODIFY);
            }
        }
        "icone" => {
            let caminho = largo(resto);
            let h = unsafe { LoadImageW(std::ptr::null_mut(), caminho.as_ptr(), IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE) };
            if !h.is_null() {
                com(|e| e.icone = h as HICON);
                if com(|e| e.na_bandeja) {
                    dados(NIM_MODIFY);
                }
            }
        }
        "mostrar" => por_na_bandeja(),
        _ => {}
    }
}

unsafe extern "system" fn tratar(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_LINHA => {
            while let Some(linha) = comum::proxima_linha() {
                ordem(&linha);
            }
            0
        }
        WM_FIM => {
            if com(|e| e.na_bandeja) {
                dados(NIM_DELETE);
            }
            PostQuitMessage(0);
            0
        }
        WM_ICONE => {
            let evento = (l as u32) & 0xFFFF;
            if evento == WM_LBUTTONUP || evento == WM_RBUTTONUP {
                abrir_menu();
            }
            0
        }
        _ => {
            // O Explorer reiniciou e a bandeja nasceu vazia
            if m != 0 && m == com(|e| e.barra_recriada) && com(|e| e.na_bandeja) {
                dados(NIM_ADD);
                return 0;
            }
            DefWindowProcW(h, m, w, l)
        }
    }
}

pub fn rodar() {
    let recriada = unsafe { RegisterWindowMessageW(largo("TaskbarCreated").as_ptr()) };
    let icone = desenhar_icone();
    let janela = comum::janela_invisivel("GrabAnythingBandeja", "GrabAnything bandeja", tratar);
    com(|e| {
        e.janela = janela;
        e.icone = icone;
        e.barra_recriada = recriada;
    });
    comum::ouvir_entrada(janela);
    comum::rodar_mensagens();
}
