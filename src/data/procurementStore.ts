import { createListStore } from '@/data/demoStore'
import { materialRequests } from '@/data/mockData'

/** Material requests shared by the request form, the list and the dashboard. */
export const materialRequestStore = createListStore(materialRequests)
export const useMaterialRequests = materialRequestStore.useItems
