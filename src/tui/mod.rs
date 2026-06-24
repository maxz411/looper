//! Terminal setup, the input thread, and the async event loop that ties input,
//! run events, and redraws together.

mod app;
mod editor;
mod graph;
mod render;
mod review;
mod shortcuts;

use std::path::PathBuf;
use std::time::Duration;

use anyhow::Result;
use ratatui::crossterm::event::{
    self, DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture,
    Event, KeyboardEnhancementFlags, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
};
use ratatui::crossterm::execute;
use tokio::sync::mpsc;

use crate::run::RunEvent;
use crate::tree::{AgentKind, Tree};

use app::App;

/// Launch the TUI. `start_in_runner` immediately runs the tree (used by `run`/`loop`).
pub async fn run(
    tree: Tree,
    path: Option<PathBuf>,
    default_agent: AgentKind,
    start_in_runner: bool,
) -> Result<()> {
    let mut terminal = ratatui::init();
    execute!(
        std::io::stdout(),
        EnableMouseCapture,
        EnableBracketedPaste,
        PushKeyboardEnhancementFlags(KeyboardEnhancementFlags::REPORT_EVENT_TYPES)
    )?;
    // Tracks whether the terminal's mouse is currently captured by the app.
    // Selection and inline editing release it so native terminal selection/copy works.
    let mut mouse_captured = true;

    // Read terminal input on a dedicated thread, forwarding to the async loop.
    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<Event>();
    std::thread::spawn(move || {
        loop {
            match event::poll(Duration::from_millis(200)) {
                Ok(true) => match event::read() {
                    Ok(ev) => {
                        if input_tx.send(ev).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                },
                Ok(false) => {}
                Err(_) => break,
            }
        }
    });

    let (run_tx, mut run_rx) = mpsc::unbounded_channel::<RunEvent>();
    let (review_tx, mut review_rx) = mpsc::unbounded_channel::<review::ReviewEvent>();
    let mut app = App::new(
        tree,
        path,
        default_agent,
        run_tx,
        review_tx,
        start_in_runner,
    );
    // A brisk tick keeps spinners and elapsed timers animating smoothly.
    let mut ticker = tokio::time::interval(Duration::from_millis(100));

    let result = loop {
        // Release or grab the mouse so it matches text-selection/editing state.
        let want_capture = app.wants_mouse_capture();
        if want_capture != mouse_captured {
            let toggle = if want_capture {
                execute!(std::io::stdout(), EnableMouseCapture)
            } else {
                execute!(std::io::stdout(), DisableMouseCapture)
            };
            if let Err(error) = toggle {
                break Err(error.into());
            }
            mouse_captured = want_capture;
        }

        // Keep the app's notion of the screen size current so input handlers can
        // run graph scroll/hit-test math without the frame in hand.
        if let Ok(size) = terminal.size() {
            app.set_viewport(ratatui::layout::Rect::new(0, 0, size.width, size.height));
        }

        if let Err(error) = terminal.draw(|frame| render::draw(frame, &app)) {
            break Err(error.into());
        }

        tokio::select! {
            maybe = input_rx.recv() => match maybe {
                Some(Event::Key(key)) => app.on_key(key),
                Some(Event::Paste(text)) => app.on_paste(text),
                Some(Event::Mouse(mouse)) => {
                    if let Ok(area) = terminal.size() {
                        app.on_mouse(mouse, area.into());
                    }
                }
                Some(_) => {}
                None => app.quit = true,
            },
            Some(event) = run_rx.recv() => app.on_run_event(event),
            Some(event) = review_rx.recv() => review::on_event(&mut app, event),
            _ = ticker.tick() => app.tick(),
        }

        if app.quit {
            break Ok(());
        }
    };

    let cleanup = execute!(
        std::io::stdout(),
        DisableMouseCapture,
        DisableBracketedPaste,
        PopKeyboardEnhancementFlags
    );
    ratatui::restore();
    cleanup?;
    result
}
