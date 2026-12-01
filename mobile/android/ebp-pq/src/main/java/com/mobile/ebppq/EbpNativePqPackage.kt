package com.mobile.ebppq

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class EbpNativePqPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext) =
    listOf(EbpNativePqModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
