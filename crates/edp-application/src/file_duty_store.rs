use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use edp_core::{DutyFailureDisposition, DutyOperation, DutyQueueStatus};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    DutyAttachment, DutyAttachmentError, DutyAttachmentStore, DutyOperationStore, PortFuture,
};

const MAX_ATTACHMENT_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Clone)]
pub struct FileDutyOperationStore {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl FileDutyOperationStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn insert_operation(&self, operation: DutyOperation) -> Result<(), String> {
        let _guard = self.lock.lock().map_err(|error| error.to_string())?;
        let mut operations = self.read_operations()?;
        if operations.iter().any(|item| item.id == operation.id) {
            return Err(format!("operation {} already exists", operation.id));
        }
        operations.push(operation);
        self.write_operations(&operations)
    }

    pub fn discard_quarantined_operation(&self, id: uuid::Uuid) -> Result<(), String> {
        let _guard = self.lock.lock().map_err(|error| error.to_string())?;
        let mut operations = self.read_operations()?;
        let Some(index) = operations.iter().position(|item| item.id == id) else {
            return Err(format!("operation {id} not found"));
        };
        let operation = &operations[index];
        let is_quarantined = matches!(
            operation.status,
            DutyQueueStatus::Unknown | DutyQueueStatus::Quarantined
        ) || matches!(
            operation.failure_disposition,
            Some(DutyFailureDisposition::Unknown | DutyFailureDisposition::Quarantined)
        );
        if !is_quarantined {
            return Err(format!("operation {id} is not quarantined or unknown"));
        }
        operations.remove(index);
        self.write_operations(&operations)
    }

    pub fn store_attachment(
        &self,
        id: uuid::Uuid,
        source: impl AsRef<Path>,
        file_name: &str,
        mime_type: &str,
    ) -> Result<(), DutyAttachmentError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
        let mime_type = mime_type.trim().to_ascii_lowercase();
        if !matches!(
            mime_type.as_str(),
            "image/jpeg" | "image/png" | "image/webp"
        ) {
            return Err(DutyAttachmentError::Corrupt(
                "unsupported image MIME type".into(),
            ));
        }
        let file_name = sanitize_file_name(file_name)?;
        let source = File::open(source).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                DutyAttachmentError::Missing
            } else {
                DutyAttachmentError::Storage(error.to_string())
            }
        })?;
        let source_size = source
            .metadata()
            .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?
            .len();
        if source_size == 0 || source_size > MAX_ATTACHMENT_BYTES {
            return Err(DutyAttachmentError::Corrupt(
                "attachment size is outside the accepted limit".into(),
            ));
        }
        let mut bytes = Vec::with_capacity(source_size as usize);
        source
            .take(MAX_ATTACHMENT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
        if bytes.is_empty() || bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
            return Err(DutyAttachmentError::Corrupt(
                "attachment size is outside the accepted limit".into(),
            ));
        }
        let sha256 = format!("{:x}", Sha256::digest(&bytes));
        let metadata = AttachmentMetadata {
            id,
            file_name,
            mime_type,
            byte_size: bytes.len() as u64,
            sha256,
        };
        let metadata_path = self.attachment_path(id, "json");
        if metadata_path.exists() {
            let existing = self.read_attachment(id)?;
            if existing.sha256 == metadata.sha256
                && existing.file_name == metadata.file_name
                && existing.mime_type == metadata.mime_type
            {
                return Ok(());
            }
            return Err(DutyAttachmentError::Corrupt(
                "attachment ID already refers to different bytes".into(),
            ));
        }
        let directory = self.attachment_directory();
        fs::create_dir_all(&directory)
            .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
        write_atomic(&self.attachment_path(id, "bin"), &bytes)?;
        let encoded = serde_json::to_vec(&metadata)
            .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
        write_atomic(&metadata_path, &encoded)?;
        Ok(())
    }

    fn attachment_directory(&self) -> PathBuf {
        self.path.with_extension("attachments")
    }

    fn attachment_path(&self, id: uuid::Uuid, extension: &str) -> PathBuf {
        self.attachment_directory()
            .join(format!("{id}.{extension}"))
    }

    fn read_attachment(&self, id: uuid::Uuid) -> Result<DutyAttachment, DutyAttachmentError> {
        let metadata_bytes = read_bounded(
            &self.attachment_path(id, "json"),
            4 * 1024,
            DutyAttachmentError::Corrupt("attachment metadata is too large".into()),
        )?;
        let metadata: AttachmentMetadata = serde_json::from_slice(&metadata_bytes)
            .map_err(|error| DutyAttachmentError::Corrupt(error.to_string()))?;
        if metadata.id != id
            || !matches!(
                metadata.mime_type.as_str(),
                "image/jpeg" | "image/png" | "image/webp"
            )
            || !sanitize_file_name(&metadata.file_name)
                .is_ok_and(|file_name| file_name == metadata.file_name)
            || metadata.byte_size == 0
            || metadata.byte_size > MAX_ATTACHMENT_BYTES
        {
            return Err(DutyAttachmentError::Corrupt(
                "attachment metadata is invalid".into(),
            ));
        }
        let bytes = read_bounded(
            &self.attachment_path(id, "bin"),
            MAX_ATTACHMENT_BYTES,
            DutyAttachmentError::Corrupt("attachment file is too large".into()),
        )?;
        let digest = format!("{:x}", Sha256::digest(&bytes));
        if bytes.len() as u64 != metadata.byte_size || digest != metadata.sha256 {
            return Err(DutyAttachmentError::Corrupt(
                "attachment bytes do not match persisted metadata".into(),
            ));
        }
        Ok(DutyAttachment {
            id,
            file_name: metadata.file_name,
            mime_type: metadata.mime_type,
            byte_size: metadata.byte_size,
            sha256: metadata.sha256,
            bytes,
        })
    }

    fn read_operations(&self) -> Result<Vec<DutyOperation>, String> {
        match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|error| format!("invalid duty operation store: {error}")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write_operations(&self, operations: &[DutyOperation]) -> Result<(), String> {
        let parent = self
            .path
            .parent()
            .ok_or_else(|| "duty operation store path has no parent".to_owned())?;
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        let temporary = self.path.with_extension("json.tmp");
        let bytes = serde_json::to_vec(operations).map_err(|error| error.to_string())?;
        let mut file = File::create(&temporary).map_err(|error| error.to_string())?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        fs::rename(&temporary, &self.path).map_err(|error| error.to_string())?;
        if let Ok(directory) = File::open(Path::new(parent)) {
            let _ = directory.sync_all();
        }
        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct AttachmentMetadata {
    id: uuid::Uuid,
    file_name: String,
    mime_type: String,
    byte_size: u64,
    sha256: String,
}

fn sanitize_file_name(value: &str) -> Result<String, DutyAttachmentError> {
    let name = value.rsplit(['/', '\\']).next().unwrap_or_default().trim();
    if name.is_empty() || name.len() > 255 || name.chars().any(|character| character.is_control()) {
        return Err(DutyAttachmentError::Corrupt(
            "attachment file name is invalid".into(),
        ));
    }
    Ok(name.to_owned())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), DutyAttachmentError> {
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
    fs::rename(&temporary, path).map_err(|error| DutyAttachmentError::Storage(error.to_string()))
}

fn read_bounded(
    path: &Path,
    limit: u64,
    oversize: DutyAttachmentError,
) -> Result<Vec<u8>, DutyAttachmentError> {
    let file = File::open(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            DutyAttachmentError::Missing
        } else {
            DutyAttachmentError::Storage(error.to_string())
        }
    })?;
    if file
        .metadata()
        .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?
        .len()
        > limit
    {
        return Err(oversize.clone());
    }
    let mut bytes = Vec::new();
    file.take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
    if bytes.len() as u64 > limit {
        return Err(oversize);
    }
    Ok(bytes)
}

impl DutyOperationStore for FileDutyOperationStore {
    fn load_operations<'a>(&'a self) -> PortFuture<'a, Result<Vec<DutyOperation>, String>> {
        Box::pin(async move {
            let _guard = self.lock.lock().map_err(|error| error.to_string())?;
            self.read_operations()
        })
    }

    fn save_operation<'a>(
        &'a self,
        operation: &'a DutyOperation,
    ) -> PortFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let _guard = self.lock.lock().map_err(|error| error.to_string())?;
            let mut operations = self.read_operations()?;
            let stored = operations
                .iter_mut()
                .find(|stored| stored.id == operation.id)
                .ok_or_else(|| format!("operation {} not found", operation.id))?;
            *stored = operation.clone();
            self.write_operations(&operations)
        })
    }
}

impl DutyAttachmentStore for FileDutyOperationStore {
    fn load_attachment<'a>(
        &'a self,
        id: uuid::Uuid,
    ) -> PortFuture<'a, Result<DutyAttachment, DutyAttachmentError>> {
        Box::pin(async move {
            let _guard = self
                .lock
                .lock()
                .map_err(|error| DutyAttachmentError::Storage(error.to_string()))?;
            self.read_attachment(id)
        })
    }
}

#[cfg(test)]
mod tests {
    use edp_core::{DutyGenerationEnvelope, DutyOperationKind, DutyQueueStatus};
    use uuid::Uuid;

    use super::*;

    fn test_path() -> PathBuf {
        std::env::temp_dir()
            .join(format!("edp-duty-store-{}", Uuid::new_v4()))
            .join("operations.json")
    }

    fn operation() -> DutyOperation {
        DutyOperation {
            id: Uuid::new_v4(),
            client_id: Uuid::new_v4(),
            owner_class: "12A1".into(),
            generation: Some(DutyGenerationEnvelope {
                school_year_id: 8,
                generation: 3,
                generation_capability: "capability".into(),
                installation_id: "installation".into(),
            }),
            kind: DutyOperationKind::AddViolation,
            sequence: Some(1),
            created_at: "2026-12-29T00:00:00Z".into(),
            payload: serde_json::json!({"note": "persisted"}),
            attachment_ids: Vec::new(),
            status: DutyQueueStatus::Pending,
            retry_count: 0,
            next_attempt_at_ms: 0,
            last_error: None,
            server_receipt: None,
            failure_class: None,
            failure_disposition: None,
            completed_at: None,
        }
    }

    #[test]
    fn reload_preserves_operation_state_generation_and_capability() {
        let path = test_path();
        let store = FileDutyOperationStore::new(&path);
        let mut item = operation();
        item.status = DutyQueueStatus::Quarantined;
        item.last_error = Some("generation closed".into());
        store.insert_operation(item.clone()).unwrap();

        let loaded = FileDutyOperationStore::new(&path)
            .read_operations()
            .unwrap();
        assert_eq!(loaded, [item]);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn malformed_store_is_reported_without_being_overwritten() {
        let path = test_path();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"not-json").unwrap();
        let store = FileDutyOperationStore::new(&path);

        assert!(store.insert_operation(operation()).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"not-json");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn discard_removes_only_the_selected_quarantined_operation() {
        let path = test_path();
        let store = FileDutyOperationStore::new(&path);
        let mut held = operation();
        held.status = DutyQueueStatus::Quarantined;
        let held_id = held.id;
        let later = operation();
        store.insert_operation(held).unwrap();
        store.insert_operation(later.clone()).unwrap();

        store.discard_quarantined_operation(held_id).unwrap();

        assert_eq!(store.read_operations().unwrap(), [later]);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn discard_rejects_pending_operations() {
        let path = test_path();
        let store = FileDutyOperationStore::new(&path);
        let pending = operation();
        let pending_id = pending.id;
        store.insert_operation(pending.clone()).unwrap();

        assert!(store.discard_quarantined_operation(pending_id).is_err());
        assert_eq!(store.read_operations().unwrap(), [pending]);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn attachment_bytes_are_persisted_and_integrity_checked() {
        let path = test_path();
        let store = FileDutyOperationStore::new(&path);
        let source = path.parent().unwrap().join("source.png");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&source, b"image-bytes").unwrap();
        let id = Uuid::new_v4();
        store
            .store_attachment(id, &source, "evidence.png", "image/png")
            .unwrap();

        let attachment = store.read_attachment(id).unwrap();
        assert_eq!(attachment.bytes, b"image-bytes");
        assert_eq!(attachment.file_name, "evidence.png");
        assert_eq!(attachment.byte_size, 11);

        fs::write(store.attachment_path(id, "bin"), b"changed-bytes").unwrap();
        assert!(matches!(
            store.read_attachment(id),
            Err(DutyAttachmentError::Corrupt(_))
        ));
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn missing_source_attachment_fails_closed() {
        let path = test_path();
        let store = FileDutyOperationStore::new(&path);

        assert_eq!(
            store.store_attachment(
                Uuid::new_v4(),
                path.parent().unwrap().join("missing.png"),
                "missing.png",
                "image/png"
            ),
            Err(DutyAttachmentError::Missing)
        );
    }
}
