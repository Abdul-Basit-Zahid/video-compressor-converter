// Apify checks every saved result against .actor/dataset_schema.json and fails the run when a value
// has the wrong type. An empty (null) value counts as wrong, so leave such fields out.
export function withoutEmpty(record) {
    return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null && value !== undefined));
}

/** Replaces Apify's bare "Insufficient permissions" with the way to fix it. Other errors pass through unchanged. */
export function explainAccess(error) {
    if (!/insufficient permissions for the dataset/i.test(error?.message || '')) return error;
    return new Error('This run isn\'t allowed to read that dataset. Choose it in the dataset field. When this Actor runs as an integration, open the JSON tab of the integration and add "datasetId": "{{resource.defaultDatasetId}}".');
}
