use super::*;

#[tokio::test]
async fn paste_preserves_ids_and_only_retries_id_conflicts() {
    let Some(f) = Fixture::new(STANDALONE).await else { return };
    let server = &f.runtime.server;
    let ns = f.namespace("items");
    let paste = |docs: Vec<&str>, policy: &'static str| {
        let sources: Vec<String> = docs.into_iter().map(str::to_owned).collect();
        let ns = &ns;
        async move { collection::paste(server, ns, &sources, policy).await }
    };
    assert!(paste(vec!["{}", "null"], "skip").await.is_err());
    assert!(paste(vec!["{}", "{\"$where\":\"x\"}"], "skip").await.is_err());
    assert!(f.all("items").await.is_empty());
    server
        .command(&f.database, doc! { "create": "items", "validator": { "name": { "$exists": true } } })
        .await
        .unwrap();
    let rejected = paste(vec!["{}"], "skip").await.unwrap();
    assert_eq!(rejected["skippedCount"], 0);
    assert_eq!(rejected["failedCount"], 1);
    assert_eq!(rejected["firstError"], "Document 1: Document failed validation (121).");
    server
        .command(
            &f.database,
            doc! {
                "createIndexes": "items", "indexes": [{ "key": { "name": 1 }, "name": "name_1", "unique": true }]
            },
        )
        .await
        .unwrap();
    let first = r#"{"_id":null,"name":"original","value":{"$numberLong":"7"}}"#;
    let second = r#"{"_id":null,"name":"copy"}"#;
    let conflict = r#"{"_id":1,"name":"original"}"#;
    let result = paste(vec![first, second, conflict, r#"{"name":"last"}"#], "skip").await.unwrap();
    assert_eq!(
        result,
        json!({
            "requestedCount": 4, "insertedCount": 2, "skippedCount": 1, "failedCount": 1,
            "firstError": "Document 3: Duplicate key on a unique index (11000)."
        })
    );
    let result = paste(vec![second, first], "newId").await.unwrap();
    assert_eq!(result["insertedCount"], 1);
    assert_eq!(result["failedCount"], 1);
    assert_eq!(result["skippedCount"], 0);
    let stored = f.all("items").await;
    assert_eq!(stored.len(), 3);
    assert_eq!(stored[0], doc! { "_id": null, "name": "original", "value": 7i64 });
    assert!(stored.iter().any(|row| row.get_str("name") == Ok("copy") && row.get_object_id("_id").is_ok()));
    f.finish().await;
}
