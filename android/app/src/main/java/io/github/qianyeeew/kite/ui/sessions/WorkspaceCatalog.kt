package io.github.qianyeeew.kite.ui.sessions

import io.github.qianyeeew.kite.data.api.ApiException
import io.github.qianyeeew.kite.data.api.Workspace
import io.github.qianyeeew.kite.data.live.OfflineException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class WorkspaceCatalogState(
    val workspaces: List<Workspace> = emptyList(),
    val loading: Boolean = false,
    val failed: Boolean = false,
)

/** 页面可见时更新项目名称与空项目；断线不清空上次成功的内容。 */
class WorkspaceCatalog(
    private val scope: CoroutineScope,
    /** 读取电脑上登记的项目。不在线时抛出 [OfflineException]。 */
    private val load: suspend () -> List<Workspace>,
) {
    private val mutable = MutableStateFlow(WorkspaceCatalogState())
    val state = mutable.asStateFlow()
    private var request: Job? = null

    fun refresh() {
        if (request?.isActive == true) return
        mutable.value = mutable.value.copy(loading = true, failed = false)
        request =
            scope.launch {
                try {
                    mutable.value = WorkspaceCatalogState(load())
                } catch (_: OfflineException) {
                    mutable.value = mutable.value.copy(loading = false, failed = true)
                } catch (_: ApiException) {
                    mutable.value = mutable.value.copy(loading = false, failed = true)
                }
            }
    }
}

/**
 * 一台电脑上几条连接各自登记的项目（合并显示，ADR 0018）。每条连接一个 [WorkspaceCatalog]，第一次刷新时建。
 */
class MachineCatalog(
    private val scope: CoroutineScope,
    /** 读取一条连接上登记的项目。不在线时抛出 [OfflineException]。 */
    private val load: (hostId: String) -> suspend () -> List<Workspace>,
) {
    private val catalogs = HashMap<String, WorkspaceCatalog>()
    private val mutable = MutableStateFlow<Map<String, WorkspaceCatalogState>>(emptyMap())

    /** 连接 → 它的项目。还没刷新过的连接没有。 */
    val state = mutable.asStateFlow()

    /** 刷新这几条连接（只在主线程上调用）。 */
    fun refresh(hostIds: List<String>) {
        hostIds.forEach { id ->
            catalogs
                .getOrPut(id) {
                    WorkspaceCatalog(scope, load(id)).also { catalog ->
                        scope.launch { catalog.state.collect { value -> mutable.update { it + (id to value) } } }
                    }
                }.refresh()
        }
    }
}
