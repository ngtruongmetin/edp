use std::sync::Arc;

use edp_api::{ApiClient, ApiError, MemorySessionStore};

#[tokio::test]
async fn reads_public_login_and_schedule_contracts_from_live_backend() {
    let Ok(base_url) = std::env::var("EDP_API_BASE_URL") else {
        return;
    };
    let api = ApiClient::new(&base_url, Arc::new(MemorySessionStore::default())).unwrap();

    let classes = api.classes().await.unwrap();
    assert!(!classes.is_empty());
    assert!(
        classes
            .iter()
            .all(|class| class.id > 0 && !class.name.is_empty())
    );

    let weeks = api.schedule().await.unwrap();
    assert!(!weeks.is_empty());
    assert!(weeks.iter().all(|week| week.id > 0));

    assert!(matches!(
        api.current_user().await,
        Err(ApiError::Server { status, .. }) if status.as_u16() == 401
    ));
}
