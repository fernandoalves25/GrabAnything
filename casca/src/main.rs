//! grabanything.exe — a parte do GrabAnything que conversa com o Windows.
//!
//!   grabanything.exe              abre o programa, sem terminal (uma cópia só)
//!   grabanything.exe --terminal   abre com um terminal mostrando as mensagens
//!   grabanything.exe --treino     página para treinar os atalhos de pânico
//!
//! Usados pelo próprio programa:
//!   grabanything.exe --bandeja    ícone e menu da bandeja (ver bandeja.rs)
//!   grabanything.exe --panico     troca de janelas do pânico (ver panico.rs)

#![windows_subsystem = "windows"]

mod abridor;
mod bandeja;
mod comum;
mod panico;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let tem = |a: &str| args.iter().any(|x| x == a);
    let codigo = if tem("--panico") {
        panico::rodar(tem("--discreto"));
        0
    } else if tem("--bandeja") {
        bandeja::rodar();
        0
    } else if tem("--treino") {
        abridor::treino()
    } else {
        let terminal = tem("--terminal");
        abridor::rodar(terminal, args.into_iter().filter(|a| a != "--terminal").collect())
    };
    std::process::exit(codigo);
}
