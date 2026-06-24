use std::collections::BTreeMap;
use std::fmt;

use crate::review::files::{ReviewFile, ReviewFileId, ReviewScope};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct QuickAccessSlot(u8);

impl QuickAccessSlot {
    pub fn from_digit(ch: char) -> Option<Self> {
        match ch {
            '1'..='9' => Some(QuickAccessSlot(ch as u8 - b'0')),
            _ => None,
        }
    }

    pub fn number(self) -> u8 {
        self.0
    }
}

impl fmt::Display for QuickAccessSlot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.number())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct QuickAccessSlots {
    slots: BTreeMap<QuickAccessSlot, ReviewFileId>,
}

impl QuickAccessSlots {
    pub fn pin(&mut self, slot: QuickAccessSlot, file_id: ReviewFileId) {
        self.slots.retain(|_, pinned| pinned != &file_id);
        self.slots.insert(slot, file_id);
    }

    pub fn slot_for(&self, file_id: &ReviewFileId) -> Option<QuickAccessSlot> {
        self.slots
            .iter()
            .find_map(|(slot, pinned)| (pinned == file_id).then_some(*slot))
    }

    pub fn resolve(
        &self,
        slot: QuickAccessSlot,
        files: &[ReviewFile],
    ) -> Result<ReviewFileId, QuickAccessError> {
        let file_id = self
            .slots
            .get(&slot)
            .ok_or(QuickAccessError::EmptySlot { slot })?;
        if files.iter().any(|file| file.id() == *file_id) {
            Ok(file_id.clone())
        } else {
            Err(QuickAccessError::MissingFile {
                slot,
                file_id: file_id.clone(),
            })
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuickAccessError {
    NoSelectedFile {
        slot: QuickAccessSlot,
        scope: ReviewScope,
    },
    EmptySlot {
        slot: QuickAccessSlot,
    },
    MissingFile {
        slot: QuickAccessSlot,
        file_id: ReviewFileId,
    },
}

impl fmt::Display for QuickAccessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            QuickAccessError::NoSelectedFile { slot, scope } => write!(
                f,
                "quick access slot {slot} cannot pin: no selected file in {}",
                scope.label()
            ),
            QuickAccessError::EmptySlot { slot } => {
                write!(f, "quick access slot {slot} is empty")
            }
            QuickAccessError::MissingFile { slot, file_id } => write!(
                f,
                "quick access slot {slot} points at missing review file {file_id}"
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use crate::review::files::{ReviewFileStatus, ReviewScope};

    use super::*;

    fn file(path: &str) -> ReviewFile {
        ReviewFile {
            path: PathBuf::from(path),
            old_path: None,
            status: ReviewFileStatus::Modified,
        }
    }

    fn deleted_file(path: &str) -> ReviewFile {
        ReviewFile {
            path: PathBuf::from(path),
            old_path: None,
            status: ReviewFileStatus::Deleted,
        }
    }

    #[test]
    fn parses_slots_from_digits_one_through_nine() {
        for digit in '1'..='9' {
            assert_eq!(
                QuickAccessSlot::from_digit(digit).map(|slot| slot.number()),
                Some(digit as u8 - b'0')
            );
        }

        assert_eq!(QuickAccessSlot::from_digit('0'), None);
        assert_eq!(QuickAccessSlot::from_digit('a'), None);
    }

    #[test]
    fn pinning_overwrites_slots_and_moves_duplicate_files() {
        let one = QuickAccessSlot::from_digit('1').unwrap();
        let two = QuickAccessSlot::from_digit('2').unwrap();
        let first = file("src/first.rs").id();
        let second = file("src/second.rs").id();
        let mut slots = QuickAccessSlots::default();

        slots.pin(one, first.clone());
        slots.pin(one, second.clone());
        slots.pin(two, second.clone());

        assert_eq!(slots.slot_for(&first), None);
        assert_eq!(slots.slot_for(&second), Some(two));
        assert_eq!(
            slots.resolve(one, &[file("src/first.rs"), file("src/second.rs")]),
            Err(QuickAccessError::EmptySlot { slot: one })
        );
    }

    #[test]
    fn resolves_pinned_file_after_reordering() {
        let one = QuickAccessSlot::from_digit('1').unwrap();
        let first = file("src/first.rs");
        let second = file("src/second.rs");
        let mut slots = QuickAccessSlots::default();

        slots.pin(one, first.id());

        assert_eq!(slots.resolve(one, &[second, first.clone()]), Ok(first.id()));
    }

    #[test]
    fn deleted_files_in_the_review_set_are_not_stale() {
        let one = QuickAccessSlot::from_digit('1').unwrap();
        let deleted = deleted_file("src/deleted.rs");
        let mut slots = QuickAccessSlots::default();

        slots.pin(one, deleted.id());

        assert_eq!(
            slots.resolve(one, std::slice::from_ref(&deleted)),
            Ok(deleted.id())
        );
    }

    #[test]
    fn errors_include_slot_and_file_identity() {
        let one = QuickAccessSlot::from_digit('1').unwrap();
        let two = QuickAccessSlot::from_digit('2').unwrap();
        let stale = file("src/stale.rs").id();
        let mut slots = QuickAccessSlots::default();

        slots.pin(two, stale);

        assert_eq!(
            QuickAccessError::NoSelectedFile {
                slot: one,
                scope: ReviewScope::HeadToWorkingTree,
            }
            .to_string(),
            "quick access slot 1 cannot pin: no selected file in HEAD -> working tree"
        );
        assert_eq!(
            slots.resolve(one, &[]).unwrap_err().to_string(),
            "quick access slot 1 is empty"
        );
        assert_eq!(
            slots.resolve(two, &[]).unwrap_err().to_string(),
            "quick access slot 2 points at missing review file M src/stale.rs"
        );
    }
}
