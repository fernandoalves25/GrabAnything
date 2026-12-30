//! Pânico: põe a tela de trabalho na frente, esconde o navegador e o programa, e desfaz.
//!
//! Ordens pela entrada padrão, uma por linha: `pid N` (o navegador), `isca N` (o Chrome da
//! tela de trabalho), `esconder`, `mostrar`, `alternar`, `frente` e `sair`. Responde `pronto`,
//! `escondido` e `visivel`. Se a entrada fechar (o programa caiu), desfaz tudo e termina.
//! Depois de `sair` nada volta a aparecer.
//!
//! Este processo roda solto do programa de propósito: se ele for encerrado à força, ainda
//! há quem traga as janelas de volta.

use std::cell::RefCell;
use std::ffi::c_void;

use windows_sys::core::GUID;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTOPRIMARY};
use windows_sys::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi, SetThreadDpiAwarenessContext};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

use crate::comum::{self, diga, WM_FIM, WM_LINHA};

/// Longe de qualquer monitor, mas visível: o Chrome não desenha janela escondida.
const LONGE: i32 = -20000;
const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
const TIMER: usize = 1;

#[derive(Default)]
struct Estado {
    alvo: u32,
    isca: u32,
    oculto: bool,
    discreto: bool,
    saindo: bool,
    dono: HANDLE,
    escondidas: Vec<HWND>,
    tela: Vec<HWND>,
    barra: *mut c_void,
}

thread_local! {
    static E: RefCell<Estado> = RefCell::new(Estado { dono: std::ptr::null_mut(), barra: std::ptr::null_mut(), ..Default::default() });
}

fn com<R>(f: impl FnOnce(&mut Estado) -> R) -> R {
    E.with(|e| f(&mut e.borrow_mut()))
}

// ---- Janelas ----

unsafe extern "system" fn juntar(h: HWND, p: LPARAM) -> BOOL {
    (*(p as *mut Vec<HWND>)).push(h);
    1
}

fn janelas() -> Vec<HWND> {
    let mut v: Vec<HWND> = Vec::with_capacity(256);
    unsafe { EnumWindows(Some(juntar), &mut v as *mut _ as LPARAM) };
    v
}

fn pid_de(h: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(h, &mut pid) };
    pid
}

fn texto(h: HWND) -> String {
    let mut b = [0u16; 256];
    let n = unsafe { GetWindowTextW(h, b.as_mut_ptr(), b.len() as i32) };
    String::from_utf16_lossy(&b[..n.max(0) as usize])
}

fn classe(h: HWND) -> String {
    let mut b = [0u16; 64];
    let n = unsafe { GetClassNameW(h, b.as_mut_ptr(), b.len() as i32) };
    String::from_utf16_lossy(&b[..n.max(0) as usize])
}

fn visivel(h: HWND) -> bool {
    unsafe { IsWindowVisible(h) != 0 }
}

fn sem_animacao(h: HWND) {
    let sim: i32 = 1;
    unsafe { DwmSetWindowAttribute(h, DWMWA_TRANSITIONS_FORCEDISABLED as _, &sim as *const i32 as _, 4) };
}

fn estilo(h: HWND, qual: WINDOW_LONG_PTR_INDEX) -> isize {
    unsafe { GetWindowLongPtrW(h, qual) }
}

fn mudar_estilo(h: HWND, qual: WINDOW_LONG_PTR_INDEX, valor: isize) {
    unsafe { SetWindowLongPtrW(h, qual, valor) };
}

// ---- Barra de tarefas (ITaskbarList) ----

const CLSID_TASKBARLIST: GUID = GUID::from_u128(0x56FDF344_FD6D_11d0_958A_006097C9A090);
const IID_ITASKBARLIST: GUID = GUID::from_u128(0x56FDF342_FD6D_11d0_958A_006097C9A090);

type Metodo = unsafe extern "system" fn(*mut c_void, HWND) -> i32;
type Iniciar = unsafe extern "system" fn(*mut c_void) -> i32;

fn barra_criar() -> *mut c_void {
    unsafe {
        CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let mut p: *mut c_void = std::ptr::null_mut();
        if CoCreateInstance(&CLSID_TASKBARLIST, std::ptr::null_mut(), CLSCTX_INPROC_SERVER, &IID_ITASKBARLIST, &mut p) != 0 || p.is_null() {
            return std::ptr::null_mut();
        }
        // IUnknown (3) + HrInit, AddTab, DeleteTab
        let vt = *(p as *const *const usize);
        let hr_init: Iniciar = std::mem::transmute(*vt.add(3));
        hr_init(p);
        p
    }
}

fn barra(qual: usize, h: HWND) {
    let p = com(|e| e.barra);
    if p.is_null() {
        return;
    }
    unsafe {
        let vt = *(p as *const *const usize);
        let m: Metodo = std::mem::transmute(*vt.add(qual));
        m(p, h);
    }
}
const ADD_TAB: usize = 4;
const DELETE_TAB: usize = 5;

// ---- A troca ----

/// Esconde as janelas do navegador, e também o terminal do programa, se ele foi aberto com um.
fn esconder_janelas() {
    let alvo = com(|e| e.alvo);
    for h in janelas() {
        if !visivel(h) {
            continue;
        }
        let pid = pid_de(h);
        let nossa = (alvo != 0 && pid == alvo)
            || (classe(h) == "ConsoleWindowClass" && texto(h).contains("GrabAnything"));
        if nossa {
            com(|e| if !e.escondidas.contains(&h) { e.escondidas.push(h) });
            sem_animacao(h);
            unsafe { ShowWindowAsync(h, SW_HIDE) };
        }
    }
}

fn da_isca() -> Vec<HWND> {
    let isca = com(|e| e.isca);
    if isca == 0 {
        return Vec::new();
    }
    janelas().into_iter().filter(|&h| pid_de(h) == isca && visivel(h)).collect()
}

/// Maximizada, a borda da janela fica para fora do monitor.
fn borda(h: HWND) -> i32 {
    unsafe {
        let d = GetDpiForWindow(h);
        if d == 0 {
            return 8;
        }
        GetSystemMetricsForDpi(SM_CXSIZEFRAME as i32, d) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER as i32, d)
    }
}

fn area(h: HWND) -> RECT {
    if com(|e| e.discreto) {
        return RECT { left: -9000, top: -9000, right: -8700, bottom: -8700 };
    }
    let o = borda(h);
    unsafe {
        let mut i: MONITORINFO = std::mem::zeroed();
        i.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        GetMonitorInfoW(MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTOPRIMARY), &mut i);
        let u = i.rcWork;
        RECT { left: u.left - o, top: u.top - o, right: u.right + o, bottom: u.bottom + o }
    }
}

const HWND_BOTTOM_: HWND = 1 as HWND;
const HWND_TOPMOST_: HWND = -1isize as HWND;
const HWND_NOTOPMOST_: HWND = -2isize as HWND;

fn afastar(h: HWND) {
    let a = area(h);
    unsafe { SetWindowPos(h, HWND_BOTTOM_, LONGE, 0, a.right - a.left, a.bottom - a.top, SWP_NOACTIVATE | SWP_FRAMECHANGED) };
    barra(DELETE_TAB, h);
}

/// `ShowWindow` maximizaria no monitor, à vista. Marcada enquanto oculta, ela já nasce
/// maximizada lá longe, e aparecer é só mudar de lugar.
fn maximizar(h: HWND) {
    unsafe {
        ShowWindow(h, SW_HIDE);
        if !com(|e| e.discreto) {
            if IsIconic(h) != 0 {
                mudar_estilo(h, GWL_STYLE, estilo(h, GWL_STYLE) & !(WS_MINIMIZE as isize));
            }
            if IsZoomed(h) == 0 {
                // Para onde ela vai se a pessoa clicar em restaurar
                let a = area(h);
                let (w, c) = (a.right - a.left, a.bottom - a.top);
                SetWindowPos(h, HWND_BOTTOM_, a.left + w / 8, a.top + c / 8, w * 3 / 4, c * 3 / 4, SWP_NOACTIVATE);
                mudar_estilo(h, GWL_STYLE, estilo(h, GWL_STYLE) | WS_MAXIMIZE as isize);
            }
        }
        afastar(h);
        ShowWindow(h, SW_SHOWNA);
        afastar(h);
    }
}

/// Some da barra de tarefas e do Alt+Tab, e fica pronta lá longe.
fn guardar_isca(todas: bool) {
    let discreto = com(|e| e.discreto);
    for h in da_isca() {
        if !com(|e| e.tela.contains(&h)) {
            unsafe { ShowWindow(h, SW_HIDE) };
            let ex = estilo(h, GWL_EXSTYLE);
            mudar_estilo(h, GWL_EXSTYLE, (ex | WS_EX_TOOLWINDOW as isize) & !(WS_EX_APPWINDOW as isize));
            com(|e| e.tela.push(h));
            sem_animacao(h);
            maximizar(h);
        } else if todas {
            na_barra(h, false);
            if !discreto && unsafe { IsZoomed(h) == 0 || IsIconic(h) != 0 } {
                maximizar(h);
            } else {
                afastar(h);
            }
        }
    }
}

/// À vista, a tela tem botão na barra de tarefas e entra no Alt+Tab, como um programa
/// qualquer. Guardada, some dos dois.
fn na_barra(h: HWND, sim: bool) {
    let ex = estilo(h, GWL_EXSTYLE);
    let novo = if sim {
        (ex & !(WS_EX_TOOLWINDOW as isize)) | WS_EX_APPWINDOW as isize
    } else {
        (ex | WS_EX_TOOLWINDOW as isize) & !(WS_EX_APPWINDOW as isize)
    };
    if novo != ex {
        mudar_estilo(h, GWL_EXSTYLE, novo);
    }
    barra(if sim { ADD_TAB } else { DELETE_TAB }, h);
}

/// O Windows só entrega o foco a quem já o tem: pega carona na janela da frente.
fn frente(h: HWND) {
    unsafe {
        let dela = GetWindowThreadProcessId(GetForegroundWindow(), std::ptr::null_mut());
        let eu = GetCurrentThreadId();
        let ligou = dela != 0 && dela != eu && AttachThreadInput(eu, dela, 1) != 0;
        BringWindowToTop(h);
        SetForegroundWindow(h);
        if ligou {
            AttachThreadInput(eu, dela, 0);
        }
    }
}

fn mostrar_isca() {
    let discreto = com(|e| e.discreto);
    com(|e| e.tela.retain(|&h| unsafe { IsWindow(h) != 0 }));
    let tela = com(|e| e.tela.clone());
    // Acima de tudo já no primeiro movimento: sem ser dono do foco, só assim é garantido
    for &h in &tela {
        let a = area(h);
        let onde = if discreto { std::ptr::null_mut() } else { HWND_TOPMOST_ };
        unsafe { SetWindowPos(h, onde, a.left, a.top, a.right - a.left, a.bottom - a.top, SWP_NOACTIVATE | SWP_SHOWWINDOW) };
    }
    esconder_janelas();
    // Daqui em diante é acabamento, com a tela já no lugar
    if let Some(&primeira) = tela.first() {
        if !discreto {
            frente(primeira);
        }
    }
    for &h in &tela {
        if !discreto {
            unsafe { SetWindowPos(h, HWND_NOTOPMOST_, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE) };
        }
        na_barra(h, true);
    }
}

fn mostrar_janelas() {
    let (escondidas, discreto) = com(|e| (std::mem::take(&mut e.escondidas), e.discreto));
    for &h in escondidas.iter().rev() {
        if unsafe { IsWindow(h) } != 0 {
            unsafe { ShowWindowAsync(h, SW_SHOWNA) };
        }
    }
    if let Some(&h) = escondidas.first() {
        if !discreto {
            frente(h);
        }
    }
}

fn fechar_isca() {
    let isca = com(|e| std::mem::take(&mut e.isca));
    if isca != 0 {
        unsafe {
            let p = OpenProcess(PROCESS_TERMINATE, 0, isca);
            if !p.is_null() {
                TerminateProcess(p, 0);
                CloseHandle(p);
            }
        }
    }
}

/// Saindo: some tudo já, e nada volta. O navegador fecha escondido, enquanto as abas são salvas.
fn sair() {
    if com(|e| std::mem::replace(&mut e.saindo, true)) {
        return;
    }
    let alvo = com(|e| e.alvo);
    if alvo != 0 {
        let dono = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, alvo) };
        com(|e| e.dono = dono);
    }
    esconder_janelas();
    fechar_isca();
}

fn terminar() {
    let (saindo, dono, alvo, oculto) = com(|e| (e.saindo, e.dono, e.alvo, e.oculto));
    if saindo {
        // O programa caiu no meio da saída: um navegador escondido para sempre seria pior
        if !dono.is_null() {
            unsafe {
                if WaitForSingleObject(dono, 3000) != WAIT_OBJECT_0 {
                    TerminateProcess(dono, 0);
                }
            }
        }
        // O terminal pode ser de quem abriu o programa: volta, mas só na barra de tarefas
        for h in com(|e| e.escondidas.clone()) {
            if unsafe { IsWindow(h) } != 0 && pid_de(h) != alvo {
                unsafe { ShowWindowAsync(h, SW_SHOWMINNOACTIVE) };
            }
        }
        return;
    }
    if oculto {
        mostrar_janelas();
    }
    fechar_isca();
}

/// Janelas do navegador para a frente, sem trocar de aba.
fn trazer() {
    let (saindo, oculto, alvo, discreto) = com(|e| (e.saindo, e.oculto, e.alvo, e.discreto));
    if saindo {
        return;
    }
    if oculto {
        mudar(false);
        return;
    }
    if alvo == 0 {
        return;
    }
    let mut primeira: HWND = std::ptr::null_mut();
    for h in janelas() {
        if pid_de(h) != alvo || !visivel(h) || texto(h).is_empty() {
            continue;
        }
        if primeira.is_null() || unsafe { IsIconic(h) == 0 && IsIconic(primeira) != 0 } {
            primeira = h;
        }
    }
    if primeira.is_null() {
        return;
    }
    unsafe {
        if IsIconic(primeira) != 0 {
            ShowWindowAsync(primeira, SW_RESTORE);
        }
    }
    if !discreto {
        frente(primeira);
    }
}

fn mudar(ocultar: bool) {
    let (saindo, oculto) = com(|e| (e.saindo, e.oculto));
    if saindo || ocultar == oculto {
        return;
    }
    com(|e| e.oculto = ocultar);
    if ocultar {
        mostrar_isca();
    } else {
        mostrar_janelas();
        guardar_isca(true);
    }
    diga(if ocultar { "escondido" } else { "visivel" });
}

fn ordem(l: &str) {
    if let Some(n) = l.strip_prefix("pid ") {
        let n = n.trim().parse().unwrap_or(0);
        com(|e| e.alvo = n);
    } else if let Some(n) = l.strip_prefix("isca ") {
        let n = n.trim().parse().unwrap_or(0);
        com(|e| e.isca = n);
    } else {
        match l {
            "esconder" => mudar(true),
            "mostrar" => mudar(false),
            "alternar" => {
                let o = com(|e| e.oculto);
                mudar(!o)
            }
            "frente" => trazer(),
            "sair" => sair(),
            _ => {}
        }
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
            while let Some(linha) = comum::proxima_linha() {
                ordem(&linha);
            }
            terminar();
            PostQuitMessage(0);
            0
        }
        // Janela que um site abriu depois, ou a tela ao nascer
        WM_TIMER => {
            let (oculto, saindo) = com(|e| (e.oculto, e.saindo));
            if oculto || saindo {
                esconder_janelas();
            } else {
                guardar_isca(false);
            }
            0
        }
        _ => DefWindowProcW(h, m, w, l),
    }
}

pub fn rodar(discreto: bool) {
    unsafe {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        // Medidas reais em tela com zoom
        SetThreadDpiAwarenessContext(-4isize as _);
    }
    let barra = barra_criar();
    com(|e| {
        e.discreto = discreto;
        e.barra = barra;
    });
    let janela = comum::janela_invisivel("GrabAnythingPanico", "GrabAnything pânico", tratar);
    unsafe { SetTimer(janela, TIMER, 60, None) };
    comum::ouvir_entrada(janela);
    diga("pronto");
    comum::rodar_mensagens();
}
