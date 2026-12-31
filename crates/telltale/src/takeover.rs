//! REQ: CLU-005, CLU-004, FLT-004 (ADR-335) — what a node that took over as cluster primary waits
//! for before it compiles a filter of its own.
//!
//! A replica holds the primary's compiled snapshot and none of its list sources; a node that was
//! primary before holds the sources as it last downloaded them. So a node that takes over keeps
//! serving and publishing the snapshot it took over (the inherited one) until it has a current
//! copy of every list in that snapshot that is still enabled: the content the snapshot was compiled
//! from, or content this node confirmed with the list's source since it took over. There is no
//! time limit. Disabling or removing a list ends the wait for it.
//!
//! Nothing here is on the query path.

use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};
use telltale_cluster::node::{self, Role};
use telltale_filter::fetch::Store;
use tracing::warn;

use crate::lists::{read_manifest, snapshot_versions};

/// Beside `applied.json`: which snapshot this node took over, and what it had confirmed then.
const MARK: &str = "takeover.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Mark {
    /// The last version applied as a replica, `(epoch, seq)`: another one is another takeover.
    applied: (u64, u64),
    /// The newest snapshot on disk when this node took over (0: there was none).
    snapshot: u64,
    /// When each of that snapshot's lists had last been confirmed with its source, as this node's
    /// stored copies say (lists never confirmed have no entry). A later confirmation is one since
    /// the takeover: no clock is compared, so a clock that was wrong or has been set since (a
    /// board without a battery clock) changes nothing.
    confirmed: BTreeMap<String, u64>,
}

/// Records the takeover, if this node is a primary that has applied a version as a replica. Call
/// it before the list fetcher starts, so that every confirmation the fetcher records is told apart
/// from those this node had already.
pub(crate) fn note(data_dir: &Path) {
    mark(data_dir);
}

/// This node's takeover, recorded on the first call after it: `None` for a standalone node, a
/// replica, an emergency primary, and a primary that never followed another.
fn mark(data_dir: &Path) -> Option<Mark> {
    let id = node::Identity::load(data_dir).ok().flatten()?;
    if id.meta.role != Some(Role::Primary) {
        return None;
    }
    let applied = crate::replication::last_applied_in(data_dir)?;
    let applied = (applied.epoch, applied.seq);
    let path = node::dir_of(data_dir).join(MARK);
    if let Some(m) = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Mark>(&b).ok())
        .filter(|m| m.applied == applied)
    {
        return Some(m);
    }
    let newest = snapshot_versions(&data_dir.join("snapshots")).pop();
    let confirmed = newest
        .as_ref()
        .and_then(|(_, dir)| read_manifest(dir))
        .zip(Store::open(data_dir).ok())
        .map(|(manifest, store)| {
            manifest
                .lists
                .into_iter()
                .filter_map(|l| Some((l.name.clone(), store.load_meta(&l.name).last_success?)))
                .collect()
        })
        .unwrap_or_default();
    let m = Mark {
        applied,
        snapshot: newest.map_or(0, |(v, _)| v),
        confirmed,
    };
    let tmp = path.with_extension("tmp");
    let saved = serde_json::to_vec(&m)
        .map_err(std::io::Error::other)
        .and_then(|b| std::fs::write(&tmp, b))
        .and_then(|()| std::fs::rename(&tmp, &path));
    if let Err(e) = saved {
        warn!(
            "cluster: can't record the takeover in {}: {e}",
            path.display()
        );
    }
    Some(m)
}

/// The lists a compile waits for, in the inherited snapshot's order: empty when it may go ahead.
/// `enabled` names the lists the configuration compiles now.
pub(crate) fn awaited(data_dir: &Path, store: &Store, enabled: &HashSet<&str>) -> Vec<String> {
    let Some(m) = mark(data_dir) else {
        return Vec::new();
    };
    // Once this node has compiled its own snapshot, the newest one is no longer the inherited one.
    let Some((_, dir)) = snapshot_versions(&data_dir.join("snapshots"))
        .pop()
        .filter(|(v, _)| *v == m.snapshot)
    else {
        return Vec::new();
    };
    let Some(manifest) = read_manifest(&dir) else {
        return Vec::new();
    };
    manifest
        .lists
        .into_iter()
        .filter(|l| enabled.contains(l.name.as_str()))
        .filter(|l| {
            let meta = store.load_meta(&l.name);
            let same = meta.content_hash.as_deref() == Some(l.source_hash.as_str());
            let confirmed = meta.has_content()
                && meta.last_success.is_some()
                && meta.last_success != m.confirmed.get(&l.name).copied();
            !(same || confirmed)
        })
        .map(|l| l.name)
        .collect()
}

/// At most this many list names in the log's and the health reason's sentences.
const NAMED: usize = 5;

/// `a, b, c` for up to five lists, then `and 2 more`.
pub(crate) fn names(lists: &[String]) -> String {
    let mut out = lists[..lists.len().min(NAMED)].join(", ");
    if lists.len() > NAMED {
        let _ = write!(out, " and {} more", lists.len() - NAMED);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use telltale_cluster::sync::ClusterManifest;
    use telltale_filter::compile::{CompileOptions, ListData, ListInput, compile};
    use telltale_filter::fetch::{ListMeta, content_hash};
    use telltale_filter::parse::ListOptions;

    /// A data directory of a cluster node whose snapshot `version` holds `lists` (name, rules).
    struct Node {
        dir: tempfile::TempDir,
        store: Store,
    }

    impl Node {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(dir.path()).unwrap();
            node::Identity::init(dir.path(), "t", vec!["https://127.0.0.1:1".into()], "a").unwrap();
            Self { dir, store }
        }

        fn role(&self, role: Role) {
            let mut id = node::Identity::load(self.dir.path()).unwrap().unwrap();
            id.save_role(role, 2).unwrap();
        }

        fn applied(&self, epoch: u64, seq: u64) {
            let m = ClusterManifest {
                epoch,
                seq,
                ..ClusterManifest::default()
            };
            std::fs::write(
                node::dir_of(self.dir.path()).join("applied.json"),
                serde_json::to_vec(&m).unwrap(),
            )
            .unwrap();
        }

        fn snapshot(&self, version: u64, lists: &[(&str, &str)]) {
            let inputs = lists
                .iter()
                .map(|(name, text)| ListInput {
                    name: (*name).into(),
                    options: ListOptions::default(),
                    data: ListData::Bytes(text.as_bytes().to_vec()),
                    source_hash: content_hash(text.as_bytes()),
                    size: text.len() as u64,
                })
                .collect();
            compile(
                inputs,
                &self.dir.path().join("snapshots").join(version.to_string()),
                &CompileOptions {
                    version,
                    ..CompileOptions::default()
                },
            )
            .unwrap();
        }

        /// The stored copy of `name`, last confirmed with its source at `confirmed`.
        fn copy(&self, name: &str, text: &str, confirmed: u64) {
            self.store.save_source(name, text.as_bytes()).unwrap();
            let meta = ListMeta {
                content_hash: Some(content_hash(text.as_bytes())),
                last_success: Some(confirmed),
                ..ListMeta::default()
            };
            self.store.save_meta(name, &meta).unwrap();
        }

        fn awaited(&self, enabled: &[&str]) -> Vec<String> {
            awaited(
                self.dir.path(),
                &self.store,
                &enabled.iter().copied().collect(),
            )
        }
    }

    const LISTS: [(&str, &str); 3] = [
        ("ads", "||ads.example^\n"),
        ("allow", "@@||fine.example^\n"),
        ("svc-video", "||video.example^\n"),
    ];
    const NAMES: [&str; 3] = ["ads", "allow", "svc-video"];
    const NONE: [&str; 0] = [];

    /// A primary that took over snapshot 4 of `LISTS`.
    fn took_over() -> Node {
        let n = Node::new();
        n.applied(1, 7);
        n.snapshot(4, &LISTS);
        n.role(Role::Primary);
        n
    }

    // REQ: CLU-005 — a first primary (it applied nothing), a replica and an emergency primary wait
    // for nothing.
    #[test]
    fn clu_005_only_a_primary_that_followed_another_waits() {
        let first = Node::new();
        first.snapshot(4, &LISTS);
        assert_eq!(first.awaited(&NAMES), NONE, "never a replica");
        assert!(!node::dir_of(first.dir.path()).join(MARK).exists());
        for role in [Role::Replica, Role::Emergency] {
            let n = took_over();
            n.role(role);
            assert_eq!(n.awaited(&NAMES), NONE, "{role:?}");
        }
        assert_eq!(took_over().awaited(&NAMES), NAMES);
    }

    // REQ: CLU-005, FLT-004 (ADR-335) — the inherited content, or content confirmed since the
    // takeover, is a current copy; a copy this node had already, with other content, isn't.
    #[test]
    fn flt_004_a_current_copy_is_the_inherited_content_or_one_confirmed_since() {
        let n = took_over();
        // What it had stored from the last time it was primary.
        n.copy("ads", LISTS[0].1, 100);
        n.copy("allow", "@@||old.example^\n", 100);
        n.copy("svc-video", "||old.example^\n", 100);
        // The content the snapshot was compiled from counts; the older copies don't.
        assert_eq!(n.awaited(&NAMES), ["allow", "svc-video"]);
        // Other content the source has confirmed since (a download, or a 304): current, whatever
        // the node's clock did in between.
        n.copy("allow", "@@||new.example^\n", 101);
        n.copy("svc-video", "||video2.example^\n", 50);
        assert_eq!(n.awaited(&NAMES), NONE);
        // A copy whose file is gone is no copy.
        std::fs::remove_file(n.store.dir().join("svc-video.src.zst")).unwrap();
        assert_eq!(n.awaited(&NAMES), ["svc-video"]);
    }

    // REQ: CLU-005, FLT-004 (ADR-335) — a list that is disabled or removed is not waited for, and a
    // list added after the snapshot never is.
    #[test]
    fn flt_004_disabling_removing_and_adding_lists() {
        let n = took_over();
        assert_eq!(
            n.awaited(&["ads", "svc-video", "added"]),
            ["ads", "svc-video"]
        );
        assert_eq!(n.awaited(&["added"]), NONE);
    }

    // REQ: CLU-004, CLU-005 (ADR-335) — the takeover is remembered across a restart, ends once
    // this node has its own snapshot, and starts afresh after it followed another primary.
    #[test]
    fn clu_005_the_takeover_survives_a_restart_and_ends_with_an_own_snapshot() {
        let n = took_over();
        n.copy("ads", "||old.example^\n", 100);
        note(n.dir.path());
        assert!(node::dir_of(n.dir.path()).join(MARK).is_file());
        // Confirmed after the takeover, then read again from disk, as after a restart.
        n.copy("ads", "||ads2.example^\n", 200);
        note(n.dir.path());
        assert_eq!(n.awaited(&NAMES), ["allow", "svc-video"]);
        // This node's own snapshot: nothing is inherited any more.
        n.snapshot(5, &LISTS);
        assert_eq!(n.awaited(&NAMES), NONE);
        // It followed another primary since (a newer version) and is promoted again: the copy it
        // confirmed the time before, with other content, is not current now.
        n.role(Role::Replica);
        n.applied(3, 12);
        n.role(Role::Primary);
        std::fs::remove_dir_all(n.dir.path().join("snapshots/5")).unwrap();
        assert_eq!(n.awaited(&NAMES), NAMES);
        let m = mark(n.dir.path()).unwrap();
        assert_eq!((m.applied, m.snapshot), ((3, 12), 4));
        assert_eq!(m.confirmed.get("ads"), Some(&200));
    }

    #[test]
    fn flt_004_long_waits_name_five_lists() {
        let l: Vec<String> = (1..=7).map(|i| format!("l{i}")).collect();
        assert_eq!(names(&l[..2]), "l1, l2");
        assert_eq!(names(&l), "l1, l2, l3, l4, l5 and 2 more");
    }
}
