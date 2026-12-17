<include>
  <context name="maxotel-ingress">
    <!-- The API also verifies the network source and the actual registered Contact. -->
    <extension name="maxotel-extension">
      <condition field="${sip_gateway}" expression="^maxotel-[0-9]{1,12}(-[a-f0-9]{32})?$">
        <action application="lua" data="$${conf_dir}/scripts/maxotel-ingress.lua"/>
        <action application="hangup" data="NORMAL_CLEARING"/>
      </condition>
    </extension>
    <extension name="maxotel-reject">
      <condition>
        <action application="hangup" data="CALL_REJECTED"/>
      </condition>
    </extension>
  </context>
</include>
