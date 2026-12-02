import React, {useState} from 'react';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import AppNavigator, {navigationRef} from './src/navigation/AppNavigator';
import MailSendProvider from './src/components/MailSendProvider';

const App = () => {
  const [composingMail, setComposingMail] = useState(false);
  return (
    <SafeAreaProvider>
      <MailSendProvider
        showNotifications={!composingMail}
        recover={draftId => {
          if (navigationRef.isReady())
            navigationRef.navigate('MailTab', {
              screen: 'MailCompose',
              params: {draftId},
            });
        }}>
        <AppNavigator
          onRouteChange={name => setComposingMail(name === 'MailCompose')}
        />
      </MailSendProvider>
    </SafeAreaProvider>
  );
};

export default App;
