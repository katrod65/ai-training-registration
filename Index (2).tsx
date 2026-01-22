import { useState, useEffect, useCallback } from "react";
import LandingPage from "@/components/LandingPage";
import BusinessOwnerForm from "@/components/BusinessOwnerForm";
import BookingOptions from "@/components/BookingOptions";
import ElevenLabsVoiceBooking from "@/components/ElevenLabsVoiceBooking";
import TraditionalBooking from "@/components/TraditionalBooking";
import TeamMemberForm from "@/components/TeamMemberForm";
import ConfirmationPage from "@/components/ConfirmationPage";
import ErrorBoundary from "@/components/ErrorBoundary";
import { supabase } from "@/integrations/supabase/client";
import { config, devLog, devError } from "@/lib/config";

type ViewType = 'landing' | 'form' | 'booking-options' | 'voice-booking' | 'calendar-booking' | 'team-form' | 'confirmation';

interface FormData {
  fullName: string;
  email: string;
  registrationType: "individual" | "business";
  businessName?: string;
  numberOfAttendees: string;
  aiKnowledgeLevel: string;
}

interface BookingData {
  scheduledTime?: string;
  confirmationNumber?: string;
  method?: string;
  dateTime?: string;
  notes?: string;
}

interface TeamMemberData {
  fullName: string;
  email: string;
  aiKnowledgeLevel: string;
}

const generateRegistrationId = (): string => {
  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2, 8).toUpperCase();
  return `REG-${timestamp}-${random}`;
};

// Generate a cryptographically secure invite token (32+ characters for security)
const generateSecureInviteToken = (): string => {
  const array = new Uint8Array(24);
  crypto.getRandomValues(array);
  return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
};

// Save registration to database for team member lookups
const saveRegistrationToDatabase = async (
  formData: FormData,
  registrationId: string,
  bookingData: BookingData,
  inviteToken: string
): Promise<void> => {
  try {
    const { error } = await supabase.from('registrations').insert({
      registration_id: registrationId,
      owner_name: formData.fullName,
      owner_email: formData.email,
      business_name: formData.businessName || null,
      number_of_attendees: formData.numberOfAttendees,
      ai_knowledge_level: formData.aiKnowledgeLevel,
      booking_method: bookingData.method || null,
      booking_date_time: bookingData.dateTime || bookingData.scheduledTime || null,
      team_invite_token: inviteToken,
    });

    if (error) {
      devError('Error saving registration to database:', error);
    } else {
      devLog('Registration saved to database:', registrationId);
    }
  } catch (error) {
    devError('Error saving registration:', error);
  }
};

// Webhook Functions - now using Supabase Edge Function
const sendBusinessOwnerWebhook = async (
  formData: FormData,
  registrationId: string,
  bookingData: BookingData,
  inviteToken: string
): Promise<string> => {
  // Use secure invite token in the team URL instead of predictable registration ID
  const teamRegistrationUrl = `${config.appBaseUrl}?team=${inviteToken}`;

  const payload = {
    type: 'business_owner',
    registrationId,
    fullName: formData.fullName,
    email: formData.email,
    registrationType: formData.registrationType,
    groupName: formData.businessName || '',
    attendeeCount: formData.numberOfAttendees,
    aiKnowledge: formData.aiKnowledgeLevel,
    bookingMethod: bookingData.method || 'unknown',
    bookingDateTime: bookingData.dateTime || bookingData.scheduledTime || '',
    bookingNotes: bookingData.notes || '',
    teamRegistrationUrl,
  };

  // Save to database for team member lookups (with secure invite token)
  await saveRegistrationToDatabase(formData, registrationId, bookingData, inviteToken);

  try {
    devLog('Sending business owner webhook via edge function:', payload);
    const { data, error } = await supabase.functions.invoke('zapier-webhook', {
      body: payload,
    });
    
    if (error) {
      devError('Error from zapier-webhook function:', error);
    } else {
      devLog('Business owner webhook sent successfully:', data);
    }
  } catch (error) {
    devError('Error sending business owner webhook:', error);
  }
  
  return inviteToken;
};

// Fetch registration from database using secure RPC function (now uses invite token)
const fetchRegistrationFromDatabase = async (inviteToken: string) => {
  try {
    // Validate invite token format before querying (must be 32+ chars for security)
    if (!inviteToken || typeof inviteToken !== 'string' || inviteToken.length < 32 || inviteToken.length > 100) {
      devError('Invalid invite token format');
      return null;
    }
    
    // Only allow hex characters in the token
    if (!/^[a-f0-9]+$/i.test(inviteToken)) {
      devError('Invalid invite token characters');
      return null;
    }
    
    const { data, error } = await supabase
      .rpc('get_registration_for_team', { p_invite_token: inviteToken });

    if (error) {
      devError('Error fetching registration:', error);
      return null;
    }
    
    // RPC returns an array, get first result
    if (data && data.length > 0) {
      return data[0];
    }
    return null;
  } catch (error) {
    devError('Error fetching registration:', error);
    return null;
  }
};

const sendTeamMemberWebhook = async (
  registrationId: string,
  teamData: TeamMemberData
): Promise<void> => {
  // Load owner data from database
  let ownerName = '';
  let groupName = '';
  
  const registration = await fetchRegistrationFromDatabase(registrationId);
  if (registration) {
    ownerName = registration.owner_name || '';
    groupName = registration.business_name || '';
  }

  const payload = {
    type: 'team_member',
    registrationId,
    fullName: teamData.fullName,
    email: teamData.email,
    aiKnowledge: teamData.aiKnowledgeLevel,
    ownerName,
    groupName,
  };

  try {
    devLog('Sending team member webhook via edge function:', payload);
    const { data, error } = await supabase.functions.invoke('zapier-webhook', {
      body: payload,
    });
    
    if (error) {
      devError('Error from zapier-webhook function:', error);
    } else {
      devLog('Team member webhook sent successfully:', data);
    }
  } catch (error) {
    devError('Error sending team member webhook:', error);
  }
};

const Index = () => {
  const [currentView, setCurrentView] = useState<ViewType>('landing');
  const [isTeamRegistration, setIsTeamRegistration] = useState(false);
  const [teamInviteToken, setTeamInviteToken] = useState<string>('');
  const [registrationId, setRegistrationId] = useState<string>('');
  const [inviteToken, setInviteToken] = useState<string>('');
  const [formData, setFormData] = useState<FormData | null>(null);
  const [ownerName, setOwnerName] = useState<string>('');
  const [bookingData, setBookingData] = useState<BookingData | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    // Check URL for ?team= parameter (now uses secure invite token)
    const urlParams = new URLSearchParams(window.location.search);
    const teamParam = urlParams.get('team');
    
    if (teamParam) {
      setIsTeamRegistration(true);
      setTeamInviteToken(teamParam);
      setCurrentView('team-form');
      
      // Load owner name from database for team member confirmation
      const loadOwnerName = async () => {
        const registration = await fetchRegistrationFromDatabase(teamParam);
        if (registration) {
          setOwnerName(registration.owner_name || '');
        }
      };
      loadOwnerName();
    }

    // Generate registration ID and secure invite token
    setRegistrationId(generateRegistrationId());
    setInviteToken(generateSecureInviteToken());
  }, []);

  const handleFormSubmit = (data: FormData) => {
    setFormData(data);
    setCurrentView('booking-options');
  };

  const handleBookingComplete = useCallback(async (booking: BookingData) => {
    setIsLoading(true);
    setBookingData(booking);
    
    // Send webhook if form data exists
    if (formData) {
      const savedInviteToken = await sendBusinessOwnerWebhook(formData, registrationId, booking, inviteToken);
      setInviteToken(savedInviteToken);
    }
    
    setIsLoading(false);
    setCurrentView('confirmation');
  }, [formData, registrationId, inviteToken]);

  const handleTeamMemberSubmit = useCallback(async (data: TeamMemberData) => {
    setIsLoading(true);
    
    // Send webhook
    await sendTeamMemberWebhook(teamInviteToken, data);
    
    // Update form data for confirmation page
    setFormData({
      fullName: data.fullName,
      email: data.email,
      aiKnowledgeLevel: data.aiKnowledgeLevel,
      registrationType: "business",
      numberOfAttendees: "1",
    });
    
    setIsLoading(false);
    setCurrentView('confirmation');
  }, [teamInviteToken]);

  const renderView = () => {
    switch (currentView) {
      case 'landing':
        return <LandingPage onGetStarted={() => setCurrentView('form')} />;
      case 'form':
        return <BusinessOwnerForm onSubmit={handleFormSubmit} />;
      case 'booking-options':
        return (
          <BookingOptions 
            onSelect={(option) => {
              if (option === 'voice') {
                setCurrentView('voice-booking');
              } else {
                setCurrentView('calendar-booking');
              }
            }} 
          />
        );
      case 'voice-booking':
        return (
          <ElevenLabsVoiceBooking
            registrationData={{
              fullName: formData?.fullName || '',
              email: formData?.email || '',
              businessName: formData?.businessName,
              numberOfAttendees: formData?.numberOfAttendees || '1',
            }}
            onComplete={() => {
              handleBookingComplete({
                method: 'voice',
                dateTime: new Date().toISOString(),
                notes: 'Voice booking with ElevenLabs AI',
              });
            }}
            onBack={() => setCurrentView('booking-options')}
          />
        );
      case 'calendar-booking':
        return (
          <TraditionalBooking
            onComplete={(data) => {
              handleBookingComplete({
                method: data.method,
                dateTime: data.dateTime,
                notes: data.notes,
              });
            }}
            onBack={() => setCurrentView('booking-options')}
          />
        );
      case 'team-form':
        return (
          <TeamMemberForm
            inviteToken={teamInviteToken}
            onSubmit={handleTeamMemberSubmit}
          />
        );
      case 'confirmation':
        return (
          <ConfirmationPage
            fullName={formData?.fullName || ''}
            registrationId={registrationId}
            inviteToken={isTeamRegistration ? teamInviteToken : inviteToken}
            isTeamMember={isTeamRegistration}
            ownerName={ownerName}
            attendeeCount={formData?.numberOfAttendees}
            bookingMethod={bookingData?.method}
          />
        );
      default:
        return <LandingPage onGetStarted={() => setCurrentView('form')} />;
    }
  };

  return (
    <ErrorBoundary>
      <div className={`transition-opacity duration-300 ${isLoading ? 'opacity-50 pointer-events-none' : 'opacity-100'}`}>
        {renderView()}
      </div>
      {isLoading && (
        <div className="fixed inset-0 flex items-center justify-center z-50 pointer-events-none">
          <div className="w-12 h-12 border-4 border-white/30 border-t-white rounded-full animate-spin" />
        </div>
      )}
    </ErrorBoundary>
  );
};

export default Index;
