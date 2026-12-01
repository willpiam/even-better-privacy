package com.mobile.ebpcore

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class EbpNativeCorePackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext) =
    listOf(EbpNativeCoreModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
