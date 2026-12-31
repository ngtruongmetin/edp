use std::{error::Error, fs, sync::Arc};

use edp_api::{ApiClient, MemorySessionStore};
use edp_application::{
    DutyOperationStore, DutySyncCoordinator, FileDutyOperationStore, SystemDutySyncClock,
};
use edp_core::{
    DutyFailureClass, DutyFailureDisposition, DutyGenerationEnvelope, DutyOperation,
    DutyOperationKind, DutyQueueStatus,
};
use uuid::Uuid;

#[tokio::test]
async fn local_backend_accepts_native_multipart_evidence_and_sign() -> Result<(), Box<dyn Error>> {
    let (Ok(base_url), Ok(class_name), Ok(password), Ok(session_id)) = (
        std::env::var("EDP_P3_API_BASE_URL"),
        std::env::var("EDP_P3_CLASS"),
        std::env::var("EDP_P3_PASSWORD"),
        std::env::var("EDP_P3_SESSION_CLIENT_ID"),
    ) else {
        return Ok(());
    };

    let root = std::env::temp_dir().join(format!("edp-p3-live-{}", Uuid::new_v4()));
    fs::create_dir_all(&root)?;
    let result = run_smoke(&base_url, &class_name, &password, &session_id, &root).await;
    let _ = fs::remove_dir_all(&root);
    result?;
    println!("Rust multipart upload, sign, and server-status replay checks passed");
    Ok(())
}

async fn run_smoke(
    base_url: &str,
    class_name: &str,
    password: &str,
    session_id: &str,
    root: &std::path::Path,
) -> Result<(), Box<dyn Error>> {
    let store = FileDutyOperationStore::new(root.join("queue.json"));
    let api = ApiClient::new(base_url, Arc::new(MemorySessionStore::default()))?
        .with_duty_attachment_store(Arc::new(store.clone()));
    let login = api.login_class("co_do", class_name, password).await?;
    assert!(login.success);
    let installation_id = Uuid::new_v4().to_string();
    let bootstrap = api.duty_bootstrap(&installation_id).await?;
    assert_eq!(bootstrap.installation_id, installation_id);
    let generation = DutyGenerationEnvelope {
        school_year_id: bootstrap.school_year_id,
        generation: bootstrap.generation,
        generation_capability: bootstrap.generation_capability,
        installation_id,
    };
    let session_client_id = Uuid::parse_str(session_id)?;
    let source = root.join("evidence.png");
    fs::write(
        &source,
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0],
    )?;
    let attachment_id = Uuid::new_v4();
    store.store_attachment(attachment_id, &source, "evidence.png", "image/png")?;
    let upload = operation(
        session_client_id,
        1,
        DutyOperationKind::UploadEvidence,
        generation.clone(),
        serde_json::Value::Null,
        vec![attachment_id],
    );
    let sign = operation(
        session_client_id,
        2,
        DutyOperationKind::Sign,
        generation,
        serde_json::json!({
            "signature_svg": "<svg width=\"600\" height=\"240\"><path d=\"M 2 2 L 8 8\" /></svg>",
            "signature_width": 600,
            "signature_height": 240
        }),
        Vec::new(),
    );
    let upload_id = upload.id;
    let sign_id = sign.id;
    for item in [upload, sign] {
        store.insert_operation(item)?;
    }

    let coordinator = DutySyncCoordinator::new(store.clone(), api.clone(), SystemDutySyncClock);
    let outcome = coordinator.sync_due_operations().await?;
    assert_eq!(outcome.completed, 2, "{outcome:?}");
    assert_eq!(outcome.attempted, 2, "{outcome:?}");
    assert!(
        store
            .load_operations()
            .await?
            .iter()
            .all(|operation| operation.status == DutyQueueStatus::Completed)
    );

    for id in [upload_id, sign_id] {
        let mut operation = store
            .load_operations()
            .await?
            .into_iter()
            .find(|operation| operation.id == id)
            .ok_or("operation disappeared from local store")?;
        operation.status = DutyQueueStatus::Unknown;
        operation.failure_class = Some(DutyFailureClass::Unknown);
        operation.failure_disposition = Some(DutyFailureDisposition::Unknown);
        operation.last_error = Some("lost local acknowledgement".into());
        store.save_operation(&operation).await?;
    }
    fs::remove_dir_all(root.join("queue.attachments"))?;

    let reconciled = coordinator.sync_due_operations().await?;
    assert_eq!(reconciled.completed, 2);
    assert_eq!(reconciled.attempted, 0);
    assert!(
        store
            .load_operations()
            .await?
            .iter()
            .all(|operation| operation.status == DutyQueueStatus::Completed)
    );
    Ok(())
}

fn operation(
    client_id: Uuid,
    sequence: u64,
    kind: DutyOperationKind,
    generation: DutyGenerationEnvelope,
    payload: serde_json::Value,
    attachment_ids: Vec<Uuid>,
) -> DutyOperation {
    DutyOperation {
        id: Uuid::new_v4(),
        client_id,
        owner_class: String::new(),
        generation: Some(generation),
        kind,
        sequence: Some(sequence),
        created_at: format!("2026-12-29T00:00:{sequence:02}Z"),
        payload,
        attachment_ids,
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
