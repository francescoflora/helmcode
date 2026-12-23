use std::collections::HashMap;
use std::sync::Arc;

use anyhow::{bail, Result};

use super::session::PtySession;

#[derive(Default)]
pub struct PtyManager {
    sessions: HashMap<String, Arc<PtySession>>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn contains(&self, id: &str) -> bool {
        self.sessions.contains_key(id)
    }

    pub fn insert(&mut self, id: String, session: Arc<PtySession>) -> Result<()> {
        if self.sessions.contains_key(&id) {
            bail!("terminale gi\u{e0} esistente: {id}");
        }
        self.sessions.insert(id, session);
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<Arc<PtySession>> {
        self.sessions.get(id).cloned()
    }

    pub fn close(&mut self, id: &str) -> Option<Arc<PtySession>> {
        self.sessions.remove(id)
    }

    pub fn close_all(&mut self) -> Vec<Arc<PtySession>> {
        self.sessions.drain().map(|(_, session)| session).collect()
    }
}
